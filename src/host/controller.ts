import { mkdirSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import * as vscode from 'vscode';
import { findCliFiles, isWorkspaceFile, localLocations, listCliEntries, probeCli } from '../core/cliDetectors';
import { ClaudeAdapter } from '../core/agents/claude';
import { CodexAdapter } from '../core/agents/codex';
import { GeminiAdapter } from '../core/agents/gemini';
import { OpenCodeAdapter, openCodeCandidates, type OpenCodeMember } from '../core/agents/opencode';
import { Orchestrator, mentionTaken, newConversation } from '../core/orchestrator';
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
  type Autonomy,
  type Exhaustion,
  type Prefs,
  type ViewState,
} from '../core/types';
import { extraMembers, isBuiltIn, memberKey, registerMembers, type MemberProblem } from '../core/roster';
import { locale, resolveLocale, setLocale, t } from '../i18n';
import type { ToHost, ToWebview } from '../protocol';
import { quickInputUi, runAddMember, saveCliAgent, savedPaths, saveMember, type WizardUi } from './addMember';
import { BRIDGE_BRANDS, bridgeDraft, descriptorDir, guideUri, onboardingText } from './cliBridges';
import { ConversationStore } from './store';
import { renderHtml } from './html';
import { TelegramService } from './telegram/service';

const DEFAULT_PREFS: Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'auto', autopilot: true };
/** Messages that start CLI runs; ignored in Restricted Mode. */
const RUNS_AGENTS = new Set<ToHost['type']>(['send', 'review', 'fix', 'rerun', 'debate', 'continueTeam']);
/** What the host puts into a chat's input for the user to finish and send. */
type InputMessage = Extract<ToWebview, { type: 'mention' | 'draft' }>;
/** Quotas go stale when the CLIs are also used outside Harness, so they are re-read now and then (no model calls). */
const LIMITS_POLL_MS = 5 * 60_000;
const LIMITS_MIN_GAP_MS = 60_000;

/** A `harness.extraAgents` entry as the settings hold it: anything may be missing or of the wrong type. */
interface ExtraAgentSetting extends OpenCodeMember {
  id?: unknown;
  type?: unknown;
  label?: unknown;
  enabled?: unknown;
  autoPick?: unknown;
}

const MEMBER_PROBLEMS: Record<MemberProblem['kind'], string> = {
  id: 'not a valid id (letters, digits and -, up to 20)',
  taken: 'the id is taken by another member or an @name',
  label: 'the name is not one @word of up to 20 characters, or it is taken',
};

/** A member's permission mapping as the card shows it: only the permissions set to an agent's name. */
function cliAgentsOf(member?: ExtraAgentSetting): Partial<Record<Autonomy, string>> {
  const set = member?.cliAgents ?? {};
  return Object.fromEntries((['readonly', 'auto', 'full'] as const).flatMap((k) => (typeof set[k] === 'string' && set[k].trim() ? [[k, set[k].trim()]] : [])));
}

export class Controller implements vscode.Disposable {
  private readonly adapters: Record<AgentId, AgentAdapter>;
  /** The settings of each member the user added, by id: what its adapter runs with and whether it is on. */
  private extra = new Map<AgentId, ExtraAgentSetting>();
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
  private emitTimer?: NodeJS.Timeout;
  /** The add-member wizard while it is open: a second call waits for it rather than opening another. */
  private adding?: Promise<void>;
  /** A new member's @name or a bridge draft waiting for the chat view to load, and the views loaded (said they were ready). */
  private pendingInput?: InputMessage;
  private readonly loaded = new WeakSet<vscode.Webview>();
  /** The chat view the user was last in: a bridge draft from the command palette goes there (P01S11C03). */
  private lastFocused?: vscode.Webview;
  /** Each member's CLI agents, asked once while its settings stay the same: every card menu opening would rerun the CLI. */
  private cliAgentLists = new Map<AgentId, Promise<{ agents: { id: string; description?: string }[] } | { error: string }>>();
  /** Where each member's entry is in the list in effect. */
  private extraAt = new Map<AgentId, number>();
  /** Settings writes for members, in the order they were asked for. */
  private memberWrites = Promise.resolve();
  private saveTimer?: NodeJS.Timeout;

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
    this.loadMembers(logger);

    const scratch = vscode.Uri.joinPath(context.globalStorageUri, 'scratch').fsPath;
    mkdirSync(scratch, { recursive: true });
    const router = new Router(() => this.routerConfig(), this.adapters, () => scratch);

    this.store = new ConversationStore(context);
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
        if (e.affectsConfiguration('harness.extraAgents')) this.loadMembers(logger);
        if (e.affectsConfiguration('harness.agents') || e.affectsConfiguration('harness.extraAgents')) void this.refreshAgents();
        else if (e.affectsConfiguration('harness')) this.scheduleEmit();
      }),
      // Agent paths are restricted settings: workspace values only apply once the folder is trusted.
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        this.loadMembers(logger);
        void this.refreshAgents();
      }),
    );
  }

  async init(): Promise<void> {
    const lastId = this.store.lastId();
    const last = lastId ? await this.store.load(lastId) : undefined;
    if (last) this.orch.load(last);
    await this.refreshAgents();
    void this.refreshLimits();
    void this.telegram.start();
  }

  /**
   * Registers the members in `harness.extraAgents`, in settings order, and gives each its adapter. The adapters object
   * is shared with the router and the orchestrator, so it changes in place. An entry left out is logged with why.
   */
  private loadMembers(logger: Logger): void {
    const entries = vscode.workspace.getConfiguration('harness').get<unknown>('extraAgents', []);
    // Each entry keeps its place in the list: a setting saved for a member goes back to the entry that got in.
    const list = (Array.isArray(entries) ? entries : []).flatMap((e: unknown, at) => (!!e && typeof e === 'object' ? [{ e: e as ExtraAgentSetting, at }] : []));
    const usable = list.filter(({ e }) => {
      if (e.type === 'opencode') return true;
      this.log.error(`harness.extraAgents: skipped "${String(e.id)}": type ${JSON.stringify(e.type)} isn't supported`);
      return false;
    });
    const problems = registerMembers(
      usable.map(({ e }) => ({ id: String(e.id ?? ''), label: typeof e.label === 'string' ? e.label : '', autoPick: e.autoPick === true })),
      mentionTaken,
    );
    for (const p of problems) this.log.error(`harness.extraAgents: skipped "${p.id}": ${MEMBER_PROBLEMS[p.kind]}`);
    for (const id of Object.keys(this.adapters)) if (!isBuiltIn(id)) delete this.adapters[id];
    // The member is the entry that got in, which need not be the first with its id.
    const skipped = new Set(problems.map((p) => p.index));
    const extra = new Map<AgentId, ExtraAgentSetting>();
    const extraAt = new Map<AgentId, number>();
    usable.forEach(({ e, at }, i) => {
      if (skipped.has(i)) return;
      const id = memberKey(String(e.id ?? ''));
      extra.set(id, e);
      extraAt.set(id, at);
      this.adapters[id] = new OpenCodeAdapter(id, () => this.extra.get(id) ?? {}, logger);
    });
    this.extra = extra;
    this.extraAt = extraAt;
    this.cliAgentLists.clear();
  }

  /** Answers a card menu with the agents the member's CLI offers. */
  private async sendCliAgents(id: AgentId, to: vscode.Webview): Promise<void> {
    const adapter = this.adapters[id];
    if (!(adapter instanceof OpenCodeAdapter)) return;
    let list = this.cliAgentLists.get(id);
    if (!list) {
      list = adapter.agentChoices().catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
      this.cliAgentLists.set(id, list);
    }
    const res = await list;
    // The settings changed while the CLI answered (another home, say): that answer is about a CLI no longer in use.
    if (this.cliAgentLists.get(id) !== list) return this.sendCliAgents(id, to);
    // A failed query is asked again next time: the CLI may be back by then.
    if ('error' in res) this.cliAgentLists.delete(id);
    void to.postMessage({ type: 'memberAgents', agent: id, ...res } satisfies ToWebview);
  }

  /**
   * Sets the agent one permission of a member runs as. Changes are written one after another, each onto the settings
   * as the last one left them, so two picks in a row both stay.
   */
  private setCliAgent(id: AgentId, permission: Autonomy, agent: string | undefined, from?: vscode.Webview): Promise<void> {
    const at = this.extraAt.get(id);
    this.memberWrites = this.memberWrites.then(async () => {
      try {
        if (at === undefined) throw new Error(t().agents.cliAgentsMoved);
        await saveCliAgent(id, at, permission, agent);
      } catch (e) {
        // VS Code refuses a restricted setting in an untrusted workspace, for one: the menu says why in place.
        void from?.postMessage({ type: 'memberAgents', agent: id, error: e instanceof Error ? e.message : String(e) } satisfies ToWebview);
      }
    });
    return this.memberWrites;
  }

  async refreshAgents(): Promise<void> {
    // A member without an adapter here stays registered but never shows as installed. A member removed or replaced
    // while its CLI answers keeps none of the answers: they belong to an adapter no longer in use.
    const current = (id: AgentId, adapter: AgentAdapter) => this.adapters[id] === adapter;
    const checked = await Promise.all(
      AGENT_IDS.filter((id) => this.adapters[id]).map(async (id) => {
        const adapter = this.adapters[id];
        return { adapter, status: await adapter.detect() };
      }),
    );
    const results = checked.filter(({ adapter, status }) => current(status.id, adapter));
    for (const { status: s } of results) {
      this.statuses[s.id] = s;
      this.log.info(`${s.id}: ${s.installed ? `${s.version} (${s.path})` : `unavailable: ${s.error}`}`);
    }
    this.scheduleEmit();
    // An agent found just now (a member turned on in the settings, say) has had no quota read yet. Read only while
    // someone is looking, as the regular poll does.
    const unread = results.filter(({ status }) => status.installed && !this.limits[status.id]).map(({ status }) => status.id);
    if (unread.length && (this.webviews.size || this.telegram.view().state === 'on')) {
      void this.refreshLimits(unread.filter((id) => this.available().includes(id)));
    }
    await Promise.all(
      results
        .filter(({ status }) => status.installed)
        .map(async ({ adapter, status: s }) => {
          const models = await adapter.listModels?.().catch((e) => {
            this.log.error(`${s.id}: couldn't list models: ${String(e)}`);
            return undefined;
          });
          if (current(s.id, adapter)) this.cliModels[s.id] = models;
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
        // A member removed since (even mid-run) has no adapter left to ask.
        const adapter = this.adapters[id];
        if (!adapter?.readLimits || (!force && now - (this.limitsReadAt[id] ?? 0) < LIMITS_MIN_GAP_MS)) return;
        this.limitsReadAt[id] = now;
        const limits = await adapter.readLimits().catch((e) => {
          this.log.error(`${id}: couldn't read limits: ${String(e)}`);
          return undefined;
        });
        if (limits && this.adapters[id] === adapter) this.updateLimits(id, limits);
      }),
    );
  }

  // ---------- Webviews ----------

  attach(webview: vscode.Webview): vscode.Disposable {
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist')] };
    webview.html = renderHtml(webview, this.context.extensionUri, locale());
    this.webviews.add(webview);
    const sub = webview.onDidReceiveMessage((m: ToHost) => this.handle(m, webview).catch((e) => this.log.error(`handler: ${String(e)}`)));
    return new vscode.Disposable(() => {
      sub.dispose();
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

  /**
   * Opens the add-member wizard. From a chat (`origin`), the new member's @name goes into that chat's input once it is
   * saved and on; from the command palette or the settings, into the chat view, which is shown first.
   */
  addMember(origin?: vscode.Webview, ui: WizardUi = quickInputUi()): Promise<void> {
    this.adding ??= this.runAddMember(origin, ui).finally(() => (this.adding = undefined));
    return this.adding;
  }

  private async runAddMember(origin: vscode.Webview | undefined, ui: WizardUi): Promise<void> {
    const s = t().addMember;
    const locations = localLocations(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
    const originChat = origin ?? this.lastFocused ?? (this.panel?.active ? this.panel.webview : undefined);
    const done = await runAddMember({
      ui,
      files: async d => {
        if (d.id === 'opencode') return (await openCodeCandidates(savedPaths())).filter(f => isAbsolute(f.path));
        const key = d.id === 'codex' ? 'openai.chatgpt' : d.id === 'claude' ? 'anthropic.claude-code' : undefined;
        const bundled = key && vscode.extensions.getExtension(key)?.extensionPath;
        const saved = d.builtin && vscode.workspace.getConfiguration('harness').inspect<string>('agents.' + d.builtin + '.path')?.globalValue;
        return findCliFiles(d, { ...locations, bundled, saved: saved ? [saved] : [] });
      },
      version: async (d, file, signal) => {
        if (await isWorkspaceFile(file, locations.workspace)) return { error: t().detectors.workspaceFile };
        return probeCli(d, file, signal);
      },
      identifyOpenCode: (path, version, signal) => new OpenCodeAdapter('opencode', () => ({ path }), this.logger()).probe(signal, version),
      list: (d, file, signal) => listCliEntries(d, file, vscode.workspace.isTrusted ? locations : { ...locations, workspace: undefined }, signal),
      bridge: (action, id) => action === 'draft' ? this.draftBridge(id, originChat) :
        action === 'open' ? this.openBridgeGuide(id) : this.copyOnboarding(id),
      agents: (path, home, signal) => new OpenCodeAdapter('opencode', () => ({ path, home }), this.logger()).agentChoices(signal, 10_000),
      taken: mentionTaken,
      save: saveMember,
    });
    if (!done) return;
    const { member, effective } = done;
    if (!effective) return void vscode.window.showWarningMessage(s.overridden(member.label));
    // The settings event may come after the write returns: the member has to be in before it can be named.
    if (!AGENT_IDS.includes(member.id)) this.loadMembers(this.logger());
    if (!member.enabled) {
      void this.refreshAgents();
      return void vscode.window.showInformationMessage(s.savedOff(member.label));
    }
    // The @name goes in once the member can take the message: sent at once, it would otherwise go to someone else
    // while the other CLIs are still being checked.
    const adapter = this.adapters[member.id];
    const status = adapter && (await adapter.detect());
    if (status && this.adapters[member.id] === adapter) {
      this.statuses[member.id] = status;
      this.scheduleEmit();
      // Its card is usable now: it should know from the start what quota the CLI has (OpenCode: none).
      void this.refreshLimits([member.id], true);
    }
    void this.refreshAgents();
    return this.toInput({ type: 'mention', name: member.label }, origin);
  }

  /** Puts an @name or a draft into the input of the chat it came from, or else of the side bar's chat, shown first. */
  private async toInput(message: InputMessage, origin?: vscode.Webview): Promise<void> {
    const target = origin && this.webviews.has(origin) ? origin : undefined;
    if (target) return void target.postMessage(message satisfies ToWebview);
    this.pendingInput = message;
    await vscode.commands.executeCommand('harness.chat.focus');
    this.deliverMention();
  }

  /** Hands a waiting @name or draft to the chat view in the side bar (not the editor tab), once it has loaded. */
  private deliverMention(): void {
    const view = [...this.webviews].find((w) => w !== this.panel?.webview);
    if (!this.pendingInput || !view || !this.loaded.has(view)) return;
    void view.postMessage(this.pendingInput satisfies ToWebview);
    this.pendingInput = undefined;
  }

  /** The CLI the user picks for a bridge action: a known one's id, '' for the shared guide, undefined if cancelled. */
  private async pickBridge(brand?: string): Promise<string | undefined> {
    if (brand !== undefined) return brand;
    const s = t().bridges;
    const items = [...BRIDGE_BRANDS.map((b) => ({ label: b.label, id: b.id })), { label: s.shared, id: '', detail: s.sharedHint }];
    return (await vscode.window.showQuickPick(items, { placeHolder: s.pickCli }))?.id;
  }

  /** The guide for a CLI, read from the installed extension; undefined (after a warning) when it isn't there. */
  private async bridgeGuide(brand: string | undefined): Promise<{ uri: vscode.Uri; text: string } | undefined> {
    const uri = guideUri(this.context.extensionUri, brand);
    try {
      return { uri, text: await readFile(uri.fsPath, 'utf8') };
    } catch {
      void vscode.window.showWarningMessage(t().bridges.missing(uri.fsPath));
      return undefined;
    }
  }

  /** Opens a CLI's bridge page, or the shared guide, from the installed extension (P01S11C03). */
  async openBridgeGuide(brand?: string): Promise<void> {
    const pick = await this.pickBridge(brand);
    if (pick === undefined) return;
    const guide = await this.bridgeGuide(pick || undefined);
    if (guide) await vscode.window.showTextDocument(guide.uri, { preview: true });
  }

  /**
   * Drafts a request for a member to call a CLI, after what the input already holds. Nothing runs until the user
   * finishes the task and sends it; whether the member may bridge is for the guide's rules, not for this draft.
   */
  async draftBridge(brand?: string, origin?: vscode.Webview): Promise<void> {
    // Run from the command palette, the draft belongs to the chat the user was last in. The editor tab stays the active
    // editor while the side bar has the focus, so its `active` only decides when no chat has had the focus yet.
    // Taken before the picker opens, which moves the focus.
    origin ??= this.lastFocused ?? (this.panel?.active ? this.panel.webview : undefined);
    const pick = await this.pickBridge(brand);
    if (pick === undefined) return;
    const known = BRIDGE_BRANDS.find((b) => b.id === pick);
    const guide = await this.bridgeGuide(known?.id);
    if (!guide) return;
    return this.toInput({ type: 'draft', text: bridgeDraft(guide.uri.fsPath, known?.label ?? t().bridges.unknownCli) }, origin);
  }

  /** Copies the whole onboarding text for an agent outside the extension, with this machine's descriptor folder. */
  async copyOnboarding(brand?: string): Promise<void> {
    const pick = await this.pickBridge(brand);
    if (pick === undefined) return;
    const known = BRIDGE_BRANDS.find((b) => b.id === pick);
    const shared = await this.bridgeGuide(undefined);
    const page = known && (await this.bridgeGuide(known.id));
    if (!shared || (known && !page)) return;
    const dir = descriptorDir(this.context.globalStorageUri).fsPath;
    await vscode.env.clipboard.writeText(onboardingText(shared.text, dir, known && page ? { label: known.label, page: page.text } : undefined));
    void vscode.window.showInformationMessage(t().bridges.copied(known?.label));
  }

  /** Opens the user's descriptor folder in the system file manager, creating it first. */
  async openDescriptorDir(): Promise<void> {
    const dir = descriptorDir(this.context.globalStorageUri);
    await mkdir(dir.fsPath, { recursive: true });
    await vscode.env.openExternal(dir);
  }

  private logger(): Logger {
    return { info: (m) => this.log.info(m), error: (m) => this.log.error(m) };
  }

  /** Messages from the webview, and the same from Telegram. */
  private async handle(m: ToHost, from?: vscode.Webview): Promise<void> {
    if (!vscode.workspace.isTrusted && RUNS_AGENTS.has(m.type)) return this.emit();
    switch (m.type) {
      case 'focus':
        if (from) this.lastFocused = from;
        return;
      case 'ready':
        if (from) this.loaded.add(from);
        this.deliverMention();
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
        if (/^https?:\/\//.test(m.url)) await vscode.env.openExternal(vscode.Uri.parse(m.url));
        return;
      case 'copy':
        return vscode.env.clipboard.writeText(m.text);
      case 'memberAgents':
        return from && this.sendCliAgents(m.agent, from);
      case 'setMemberAgent':
        return this.setCliAgent(m.agent, m.permission, m.cliAgent, from);
      case 'command':
        if (m.command === 'settings') await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:DimitriyKuschel.harness');
        if (m.command === 'refresh') await this.refreshAgents();
        if (m.command === 'limits' || m.command === 'refresh') await this.refreshLimits(this.available(), true);
        if (m.command === 'log') this.log.show();
        if (m.command === 'trust') await vscode.commands.executeCommand('workbench.trust.manage');
        if (m.command === 'telegram') await this.telegram.connect();
        if (m.command === 'addMember') await this.addMember(from);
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
    const msg: ToWebview = { type: 'state', state: this.viewState() };
    for (const w of this.webviews) void w.postMessage(msg);
    this.telegram.notify();
  }

  private viewState(): ViewState {
    const busy = this.orch.busyAgents();
    return {
      conversation: this.orch.conversation,
      history: this.store.list(),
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
        ...(this.adapters[id] instanceof OpenCodeAdapter && { cliAgents: cliAgentsOf(this.extra.get(id)) }),
      })),
      running: this.orch.running,
      queue: this.queue.map((q) => q.text),
      prefs: this.prefs,
      workspace: vscode.workspace.workspaceFolders?.[0]?.name,
      trusted: vscode.workspace.isTrusted,
      locale: locale(),
      telegram: this.telegram.view(),
      ...(extraMembers().length && { extraMembers: extraMembers() }),
    };
  }

  // ---------- State ----------

  private onSettled(conv: Conversation): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.store.save(conv).then(() => this.scheduleEmit()), 300);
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
    // A member the user added is off until its own entry turns it on.
    if (!isBuiltIn(id)) return this.extra.get(id)?.enabled === true;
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

  dispose(): void {
    this.orch.stop();
    clearTimeout(this.emitTimer);
    clearTimeout(this.saveTimer);
    clearInterval(this.pollTimer);
    void this.store.save(this.orch.conversation);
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
