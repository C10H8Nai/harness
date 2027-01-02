import { geminiLevels, geminiVariant } from '../core/geminiModels';
import { mkdirSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join } from 'node:path';
import * as vscode from 'vscode';
import { imagePreview, onAgentsHost, pickedImage, previewPath, promptPath, saveAttachment } from '../core/attach';
import { MediaPlayback, rememberVolume, startVolume, volumeKey, type Volume, type Volumes } from '../core/media';
import { CONVERTED_IMAGE, fileLink, IMAGE_FILE, isMedia } from '../core/paths';
import { findCliFiles, isWorkspaceFile, localLocations, listCliEntries, probeCli } from '../core/cliDetectors';
import { AcpAgentAdapter, type AcpMember } from '../core/agents/acpAgent';
import { checkCli, type CheckStage } from '../core/acp/check';
import type { CheckStep, CliDescriptor } from '../core/cliDescriptors';
import { ClaudeAdapter } from '../core/agents/claude';
import { agentName, applyLookChange, type LookChange, type LookOwner, type Looks } from '../core/appearance';
import { CodexAdapter } from '../core/agents/codex';
import { GeminiAdapter } from '../core/agents/gemini';
import { JobDesk } from './jobDesk';
import { ChatSession, type SharedDeps } from './session';
import type { BridgeTarget } from './telegram/bridge';
import { pickReviewer, withoutEmptyPick } from '../core/members';
import { chatDefaults, pickRole, sidebarStart } from '../core/roles';
import { readPanelMemory, withValidPrefs } from '../core/restore';
import { OpenCodeAdapter, openCodeCandidates, type OpenCodeMember } from '../core/agents/opencode';
import { mentionTaken } from '../core/orchestrator';
import { openOnWindows, type Logger } from '../core/proc';
import { tabIcon, tabTitle } from '../core/chatLabel';
import { Router, type RouterConfig } from '../core/router';
import {
  AGENT_IDS,
  chatName,
  keptChat,
  shownAutonomy,
  tabStatus,
  type AgentAdapter,
  type ComposerDraft,
  type AgentId,
  type AgentLimits,
  type AgentStatus,
  type AgentView,
  type Autonomy,
  type Effort,
  type Exhaustion,
  type NativeCommand,
  type Prefs,
  type ViewState,
} from '../core/types';
import { autoPicks, extraMembers, isBuiltIn, memberKey, registerMembers, type MemberProblem } from '../core/roster';
import { locale, resolveLocale, setLocale, t } from '../i18n';
import type { ToHost, ToWebview } from '../protocol';
import { ViewChannel } from './viewChannel';
import { LookStore } from './looks';
import { BACK, quickInputUi, runAddMember, saveAutoPick, saveCliAgent, savedPaths, saveMember, type WizardUi } from './addMember';
import { stageName } from './checkStep';
import { CliChecks } from './cliChecks';
import { BRIDGE_BRANDS, bridgeDraft, descriptorDir, guideUri, onboardingText } from './cliBridges';
import type { Conversation } from '../core/types';
import { ConversationStore } from './store';
import { HistorySearch } from './historySearch';
import { FileSearch } from './fileSearch';
import { manageHistory } from './historyActions';
import { renderHtml } from './html';
import { TelegramService } from './telegram/service';

const DEFAULT_PREFS: Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'auto', autopilot: true };
/** Messages that start CLI runs; ignored in Restricted Mode. */
const RUNS_AGENTS = new Set<ToHost['type']>(['send', 'nativeCommand', 'review', 'fix', 'rerun', 'debate', 'continueTeam', 'recheck']);
/** What the host puts into a chat's input for the user to finish and send. */
type InputMessage = Extract<ToWebview, { type: 'mention' | 'draft' }>;
/** How VS Code's commands name the editor groups, from the first one. */
const EDITOR_GROUPS = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'];
/** A click that takes longer than this to find its file says what it is waiting for. */
const SLOW_SEARCH_MS = 500;
/** Quotas go stale when the CLIs are also used outside Harness, so they are re-read now and then (no model calls). */
const LIMITS_POLL_MS = 5 * 60_000;
const LIMITS_MIN_GAP_MS = 60_000;
/** Whose look a webview message may change: an agent or the user. */
const isLookOwner = (x: unknown): x is LookOwner => x === 'user' || AGENT_IDS.includes(x as AgentId);
/** Pictures an agent's avatar can be. */
const AVATAR_TYPES = ['png', 'jpg', 'jpeg', 'gif', 'webp'];

/** A `harness.extraAgents` entry as the settings hold it: anything may be missing or of the wrong type. */
interface ExtraAgentSetting extends OpenCodeMember, AcpMember {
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

const ACCESS: readonly Autonomy[] = ['readonly', 'auto', 'full'];

/** A member's permission mapping as the card shows it: only the permissions set to an agent's name. */
function cliAgentsOf(member?: ExtraAgentSetting): Partial<Record<Autonomy, string>> {
  const set = member?.cliAgents ?? {};
  return Object.fromEntries((['readonly', 'auto', 'full'] as const).flatMap((k) => (typeof set[k] === 'string' && set[k].trim() ? [[k, set[k].trim()]] : [])));
}

/** An editor tab's title while its chat has no name of the user's. */
const PANEL_TITLE = 'AI Team';
/** How many closed team tabs "Reopen Closed Tab" remembers. */
const MAX_CLOSED_TABS = 20;

const VOLUMES = 'harness.media.volumes';

export class Controller implements vscode.Disposable {
  private readonly adapters: Record<AgentId, AgentAdapter>;
  private readonly desk?: JobDesk;
  private readonly sharedDeps: SharedDeps;
  /** The CLI descriptors here and what their checks found (P01S32C02). */
  private readonly checks: CliChecks;
  /** Members whose CLI is being checked again. */
  private readonly checking = new Set<AgentId>();
  /** The settings of each member the user added, by id: what its adapter runs with and whether it is on. */
  private extra = new Map<AgentId, ExtraAgentSetting>();
  private readonly store: ConversationStore;
  private readonly media: MediaPlayback;
  private readonly files = new FileSearch((e) => this.log.error(`file search: ${String(e)}`));
  /** Files being opened: a second click on a slow one joins the first. */
  private readonly opening = new Map<string, Promise<void>>();
  /** Pictures a search found are read one after another: they all turn up at once. */
  private lateShow: Promise<unknown> = Promise.resolve();
  private readonly search: HistorySearch;
  private readonly sessions = new Set<ChatSession>();
  private readonly releasing = new Set<ChatSession>();
  private readonly readyViews = new WeakSet<vscode.Webview>();
  /** Pages the user can't see now. By page rather than chat, since the side bar's page moves from one chat to another. */
  private readonly unseen = new WeakSet<vscode.Webview>();
  private readonly dirty = new Set<ChatSession>();
  private sidebar: ChatSession;
  private target: ChatSession;
  private panelsByFocus: ChatSession[] = [];
  private sidebarTouched = false;
  private sidebarOpened = false;
  private moving?: Promise<void>;
  /** Chats of the team tabs the CEO closed, the last one last (P01S01C03). */
  private readonly closedTabs: string[] = [];
  private requestDraft?: () => void;
  private takeDraft?: (draft: ComposerDraft) => void;
  private readonly statusItem: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private statuses: Partial<Record<AgentId, AgentStatus>> = {};
  /** The built-in members whose CLI was ever found on this computer: the panel lists no others (P01S32C01). */
  private readonly found: Set<AgentId>;
  /** The CLIs have been looked for once: until then nobody can say there is no team. */
  private looked = false;
  /** What each CLI offers to pin, read once per detection. */
  private cliModels: Partial<Record<AgentId, string[]>> = {};
  private limits: Partial<Record<AgentId, AgentLimits>>;
  private limitsReadAt: Partial<Record<AgentId, number>> = {};
  private readonly pollTimer: NodeJS.Timeout;
  readonly telegram: TelegramService;
  /** The CEO's names, colors and pictures for the agents; `avatar` is a file name in `avatarDir`. */
  private readonly looks: LookStore;
  private readonly avatarDir: vscode.Uri;
  private emitTimer?: NodeJS.Timeout;
  /** Loading the chat the window was last on; a restored panel waits for it before picking its own. */
  private lastLoaded?: Promise<void>;
  private closing?: Promise<void>;
  /** The add-member wizard while it is open: a second call waits for it rather than opening another. */
  private adding?: Promise<void>;
  /** A new member's @name or a bridge draft waiting for the side bar's chat to load, */
  private pendingInput?: InputMessage;
  /** Each member's CLI agents, asked once while its settings stay the same: every card menu opening would rerun the CLI. */
  private cliAgentLists = new Map<AgentId, Promise<{ agents: { id: string; description?: string }[] } | { error: string }>>();
  /** Where each member's entry is in the list in effect. */
  private extraAt = new Map<AgentId, number>();
  /** Settings writes for members, in the order they were asked for. */
  private memberWrites = Promise.resolve();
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
    this.checks = new CliChecks(descriptorDir(context.globalStorageUri).fsPath, join(context.globalStorageUri.fsPath, 'cli-checks.json'), logger, () => this.scheduleEmit());
    this.loadMembers(logger);
    this.media = new MediaPlayback(() => cfg().get<string>('media.ffmpeg')?.trim() || 'ffmpeg', logger);

    const scratch = vscode.Uri.joinPath(context.globalStorageUri, 'scratch').fsPath;
    mkdirSync(scratch, { recursive: true });
    const router = new Router(() => this.routerConfig(), this.adapters, () => scratch, (id) => this.modelChoices(id));

    this.store = new ConversationStore(context, () => this.scheduleEmit(), () => void this.refreshShared(), historyBase);
    this.search = new HistorySearch(this.store);
    this.limits = context.globalState.get('harness.limits', {});
    this.found = new Set(context.globalState.get<AgentId[]>('harness.foundAgents', []));
    this.avatarDir = vscode.Uri.joinPath(context.globalStorageUri, 'avatars');
    // Shared by every window; another window's change re-renders this one.
    this.looks = new LookStore(context.globalStorageUri.fsPath, context.globalState.get<Looks>('harness.looks'), () => this.emitAll());

    if (this.store.shared) {
      this.desk = new JobDesk(this.store, () => [...this.sessions].filter(s => this.openHere(s) || s.kind === 'background' ||
        !!s.job || this.desk?.keeps(s.orch.conversation.id)), () => this.scheduleEmit(), message => this.log.warn(message),
        () => vscode.workspace.isTrusted, {
          refresh: ids => this.refreshLimits(ids, true),
          background: chat => this.backgroundSession(chat),
          visible: s => !!s.panel || s === this.sidebar && this.sidebarOpened,
        });
      void this.store.windows?.listen((chat) => this.showHere(chat), this.desk.receiveStop).catch(() => this.log.warn('Other windows cannot switch to this one'));
      const groups = vscode.window.tabGroups;
      if (groups?.onDidChangeTabs) this.disposables.push(groups.onDidChangeTabs(e => {
        if (this.closing) return;
        const tabs = this.tabChats();
        for (const tab of e.closed) {
          const id = this.tabChat(tab);
          if (id && !tabs.includes(id)) void this.desk?.close(id).catch(() => this.log.warn('Could not close job'));
        }
        this.scheduleEmit();
      }));
    }
    this.sharedDeps = {
      desk: this.desk,
      adapters: this.adapters,
      router,
      log: logger,
      cwd: () => this.cwd(),
      available: () => this.available(),
      version: agent => this.statuses[agent]?.version,
      limits: () => this.limits,
      onLimits: (agent, limits) => this.updateLimits(agent, limits),
      onExhausted: (agent, exhausted) => this.setExhausted(agent, exhausted),
      // Claude and Codex runs report quota themselves; agy runs don't.
      onRunEnd: (agent, startedAt) => {
        if ((this.limits[agent]?.updatedAt ?? 0) < startedAt) void this.refreshLimits([agent], true);
      },
      maxIterations: () => vscode.workspace.getConfiguration('harness').get<number>('team.maxIterations', 5),
      maxHandoffs: () => vscode.workspace.getConfiguration('harness').get<number>('team.maxHandoffs', 6),
      discussionAutonomy: () => this.discussionAutonomy(),
    };
    const saved = context.workspaceState.get<Prefs>('harness.sidebarPrefs');
    const sidebarPrefs = saved && withValidPrefs(saved);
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
      vscode.window.onDidChangeWindowState(({ focused }) => { if (focused) void this.store.refresh(); if (focused) void this.checks.load().then(() => this.scheduleEmit()); }),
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
    await this.loadLast();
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
      if (e.type === 'opencode' || (e.type === 'acp' && typeof e.cli === 'string')) return true;
      this.log.error(`harness.extraAgents: skipped "${String(e.id)}": type ${JSON.stringify(e.type)} isn't supported`);
      return false;
    });
    const problems = registerMembers(
      usable.map(({ e }) => ({ id: String(e.id ?? ''), label: typeof e.label === 'string' ? e.label : '', autoPick: typeof e.autoPick === 'boolean' ? e.autoPick : undefined })),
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
      const member = () => this.extra.get(id) ?? {};
      this.adapters[id] = e.type === 'acp'
        ? new AcpAgentAdapter(id, member, this.checks, logger)
        : new OpenCodeAdapter(id, member, logger, vscode.Uri.joinPath(this.context.globalStorageUri, 'rules').fsPath);
    });
    this.extra = extra;
    this.extraAt = extraAt;
    this.cliAgentLists.clear();
  }

  /** Answers a card menu with the agents the member's CLI offers. */
  private async sendCliAgents(id: AgentId, to: ChatSession): Promise<void> {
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
    // The chat may have moved to another view meanwhile: the answer goes to the one it is in now.
    void to.webview?.postMessage({ type: 'memberAgents', agent: id, ...res } satisfies ToWebview);
  }

  /**
   * Sets the agent one permission of a member runs as. Changes are written one after another, each onto the settings
   * as the last one left them, so two picks in a row both stay.
   */
  private setCliAgent(id: AgentId, permission: Autonomy, agent: string | undefined, from?: ChatSession): Promise<void> {
    return this.writeMember(id, (at) => saveCliAgent(id, at, permission, agent), from);
  }

  private writeMember(id: AgentId, write: (at: number) => Promise<void>, from?: ChatSession): Promise<void> {
    const at = this.extraAt.get(id);
    this.memberWrites = this.memberWrites.then(async () => {
      try {
        if (at === undefined) throw new Error(t().agents.cliAgentsMoved);
        await write(at);
      } catch (e) {
        // VS Code refuses a restricted setting in an untrusted workspace, for one: the menu says why in place.
        void from?.webview?.postMessage({ type: 'memberAgents', agent: id, error: e instanceof Error ? e.message : String(e) } satisfies ToWebview);
      }
    });
    return this.memberWrites;
  }

  async refreshAgents(): Promise<void> {
    // Another window may have checked a CLI since, and the user may have changed a descriptor.
    await this.checks.load();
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
    this.looked = true;
    const fresh = results.filter(({ status }) => status.installed && isBuiltIn(status.id) && !this.found.has(status.id)).map(({ status }) => status.id);
    if (fresh.length) {
      for (const id of fresh) this.found.add(id);
      void this.context.globalState.update('harness.foundAgents', [...this.found]);
    }
    this.scheduleEmit();
    // An agent found just now (a member turned on in the settings, say) has had no quota read yet. Read only while
    // someone is looking, as the regular poll does.
    const unread = results.filter(({ status }) => status.installed && !this.limits[status.id]).map(({ status }) => status.id);
    if (unread.length && ([...this.sessions].some((s) => s.webview) || this.telegram.view().state === 'on')) {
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

  /** Loads the chat the window was last on, once; whoever comes first (init or a restored panel) starts it. */
  private loadLast(): Promise<void> {
    return (this.lastLoaded ??= (async () => {
      await this.store.ready;
      const lastId = this.store.lastId();
      const last = lastId ? await this.store.load(lastId) : undefined;
      if (last && this.store.lastId() === lastId && !this.sidebar.orch.conversation.messages.length && !this.sidebar.orch.running) {
        this.sidebar.orch.load(last, !!this.store.blocked(last));
        void this.store.opened(last);
      }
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

  private get defaultPrefs(): Prefs {
    // The memento may have changed since this window opened.
    let prefs = withoutEmptyPick(withValidPrefs({ ...DEFAULT_PREFS, ...this.context.globalState.get<Partial<Prefs>>('harness.prefs', {}) }));
    const disabled = (id?: AgentId) => id && !isBuiltIn(id) && !this.isEnabled(id);
    for (const role of ['owner', 'lead', 'moderator'] as const) {
      if (disabled(prefs.roles?.[role])) prefs = pickRole(prefs, role);
    }
    return disabled(prefs.reviewer) ? pickReviewer(prefs) : prefs;
  }

  /** The same rule as the member menu: true as long as the CLI has not said what the model takes. */
  private takesEffort(id: AgentId, model: string, effort: Effort): boolean {
    if (id === 'gemini') {
      const choices = this.modelChoices(id);
      return !choices.length || geminiLevels(choices, model).includes(effort);
    }
    return this.adapters[id]?.modelEfforts?.()[model]?.includes(effort) ?? true;
  }

  private backgroundSession(chat: Conversation): ChatSession | undefined {
    if (this.closing || this.store.blocked(chat)) return;
    const existing = this.owner(chat.id);
    if (existing) return existing;
    const s = this.createSession('background');
    s.orch.load(chat);
    return s;
  }

  private createSession(kind: ChatSession['kind'], prefs = this.defaultPrefs): ChatSession {
    const session: ChatSession = new ChatSession(kind, withValidPrefs(prefs), this.sharedDeps, this.store,
      () => this.scheduleEmit(session), () => this.scheduleEmit(), (value, change) => {
        if (change) {
          const defaults = chatDefaults(this.defaultPrefs, value, change, (...pins) => this.takesEffort(...pins));
          void this.context.globalState.update('harness.prefs', withoutEmptyPick(defaults));
        }
        if (session.kind === 'sidebar') void this.context.workspaceState.update('harness.sidebarPrefs', value);
      });
    this.sessions.add(session);
    return session;
  }

  private focused(session: ChatSession): void {
    if (session.panel && this.panelsByFocus[0] !== session) {
      this.panelsByFocus = [session, ...this.panelsByFocus.filter((s) => s !== session)];
    }
    if (session === this.target) return;
    const previous = this.target;
    this.target = session;
    this.releaseIdle(previous);
    this.telegram.targetChanged();
  }

  private releaseIdle(session: ChatSession): void {
    const idle = () => session.kind !== 'sidebar' && !session.panel && session !== this.target && !session.orch.running && !session.queue.length &&
      !session.job && !this.desk?.keeps(session.orch.conversation.id);
    if (!idle() || !this.sessions.has(session) || this.releasing.has(session)) return;
    this.releasing.add(session);
    void session.flush().then(() => {
      if (idle() && this.sessions.delete(session)) this.scheduleEmit();
    }).catch((e) => this.log.error(`session save: ${String(e)}`)).finally(() => this.releasing.delete(session));
  }

  /** 側邊欄的 webview 會留在原位，對應的 session 則可能移進編輯器。 */
  attach(view: vscode.WebviewView): vscode.Disposable {
    const { webview } = view;
    const watch = () => {
      if (view.visible && !this.sidebarOpened) {
        this.sidebarOpened = true;
        this.scheduleEmit(this.sidebar);
      }
      this.sight(webview, view.visible, this.sidebar);
    };
    const detach = this.connect(webview, () => this.sidebar);
    watch();
    const seen = view.onDidChangeVisibility(watch);
    return new vscode.Disposable(() => {
      seen.dispose();
      detach.dispose();
      if (this.sidebar.webview === webview) this.sidebar.webview = undefined;
      this.takeDraft?.({ text: '', attachments: [] });
    });
  }

  private connect(webview: vscode.Webview, owner: () => ChatSession): vscode.Disposable {
    owner().webview = webview;
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist'), this.avatarDir] };
    const sub = webview.onDidReceiveMessage((m: ToHost) => {
      const session = owner();
      if (m.type === 'ready') {
        this.channel(webview).reset();
        // A page that starts over plays nothing yet.
        this.media.close(webview);
      }
      if (m.type === 'closeMedia') return this.media.close(webview, m.id);
      if (m.type === 'mediaVolume') return this.saveVolume(webview, m.path, m.volume);
      if (m.type === 'syncState') {
        const channel = this.channel(webview);
        if (!channel.matches(m.revision)) {
          channel.reset();
          this.emit(session);
        }
        return;
      }
      if (m.type !== 'ready' && m.type !== 'lookupChats' && session === this.sidebar) this.sidebarTouched = true;
      const action = m.type === 'attach' ? this.attachFiles(webview, m)
        : m.type === 'preview' ? this.previews(session, webview, m)
        : m.type === 'lookMedia' ? this.lookMedia(session, webview, m)
        : m.type === 'openMedia' ? this.openMedia(webview, m) : this.handle(session, m);
      return action.catch((e) => this.log.error(`handler: ${String(e)}`));
    });
    webview.html = renderHtml(webview, this.context.extensionUri, locale());
    return new vscode.Disposable(() => { this.search.close(webview); this.media.close(webview); sub.dispose(); });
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
      const draft = await new Promise<ComposerDraft>((resolve, reject) => {
        this.takeDraft = resolve;
        this.requestDraft = () => {
          this.requestDraft = undefined;
          void webview.postMessage({ type: 'takeDraft' } satisfies ToWebview).then((sent) => {
            if (!sent) reject(new Error('Sidebar draft is unavailable'));
          }, reject);
        };
        if (this.readyViews.has(webview)) this.requestDraft();
      }).finally(() => { this.takeDraft = undefined; this.requestDraft = undefined; });
      session.incomingDraft = draft.text || draft.attachments.length ? draft : undefined;
    }
    const replacement = this.createSession('sidebar', sidebarStart(this.defaultPrefs, withoutEmptyPick(session.prefs)));
    void this.context.workspaceState.update('harness.sidebarPrefs', replacement.prefs);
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
    const panel = vscode.window.createWebviewPanel('harness.panel', PANEL_TITLE, column, { enableFindWidget: true, retainContextWhenHidden: true });
    this.bindPanel(session, panel);
    this.label(session);
    this.connectPanel(session, panel);
    this.focused(session);
  }

  /** The editor title action opens a fresh chat in the active group, including locked groups. */
  newTab(): void {
    this.showPanel(this.createSession('panel'), vscode.window.tabGroups.activeTabGroup.viewColumn);
  }

  async revealEditor(): Promise<void> {
    const session = this.panelsByFocus[0] ?? [...this.sessions].find((s) => s.panel);
    if (!session?.panel) return this.openInEditor();
    session.panel.reveal(session.panel.viewColumn);
    this.focused(session);
  }

  private bindPanel(session: ChatSession, panel: vscode.WebviewPanel): void {
    session.kind = 'panel';
    session.panel = panel;
    if (session.job) this.desk?.notify();
    this.scheduleEmit(session);
    // Not `active`: a tab beside the one in use, or in another window, is in view too.
    const watch = () => this.sight(panel.webview, panel.visible, session);
    watch();
    panel.onDidChangeViewState(() => {
      if (panel.active) this.focused(session);
      watch();
    });
    panel.onDidDispose(() => {
      this.panelsByFocus = this.panelsByFocus.filter((s) => s !== session);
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
    let closed = false;
    const guard = panel.onDidDispose(() => { closed = true; });
    await this.loadLast();
    const id = memory.conversationId;
    const conv = id && !this.owner(id) ? await this.store.load(id) : undefined;
    guard.dispose();
    if (closed || this.closing) return;
    // The background worker may have started during either await. Attach before creating another session.
    const existing = id ? this.owner(id) : undefined;
    if (existing === this.sidebar && !this.sidebarOpened && existing.job) {
      // A lazy sidebar can already own the restored editor's job.
      this.displaySidebar(this.createSession('sidebar', this.sidebar.prefs));
    }
    const session = existing?.kind === 'background' ? existing : this.createSession('panel', memory.prefs);
    if (session === existing) session.prefs = withValidPrefs(memory.prefs ?? this.defaultPrefs);
    this.bindPanel(session, panel);
    if (id) {
      if (existing === this.sidebar && !this.sidebarTouched && !existing.job && !existing.orch.running) {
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
    void this.desk?.close(id).catch(() => this.log.warn('Could not close job'));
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
    if (this.store.blocked(conv)) return void vscode.window.showWarningMessage(t().host.shared.occupied);
    const s = t().host;
    const name = (await vscode.window.showInputBox({ title: s.renameTitle, prompt: s.renamePrompt, value: chatName(conv, t().newChat) }))?.trim();
    if (!name) return;
    if (this.store.shared) {
      const saved = await this.store.use(conv, async current => {
        const live = this.owner(conv.id);
        if (live) {
          if (live.orch.conversation !== current) this.replaceSnapshot(live, current);
          await live.rename(name);
          this.emit(live);
        } else {
          current.name = name;
          await this.store.save(current, false);
        }
      });
      if (!saved) void vscode.window.showWarningMessage(t().host.shared.occupied);
      return this.scheduleEmit();
    }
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
    const next = this.createSession('sidebar', sidebarStart(this.defaultPrefs, this.sidebar.prefs));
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
    if (next.job) this.desk?.notify();
    this.scheduleEmit();
  }

  private async openChat(session: ChatSession, id: string, inPlace: boolean, saved?: Conversation): Promise<void> {
    if (session.orch.conversation.id === id) return;
    const conv = saved ?? (!this.owner(id) ? await this.store.load(id) : undefined);
    // A second selection can replace the sidebar while the history file is being read.
    if (!inPlace && session.kind === 'background') return;
    if (inPlace && this.store.shared?.reason(id)) return this.telegram.historyBusy();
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

  /** Brings up a chat this window has a tab for, even one VS Code hasn't loaded since the window was restored. */
  private async showHere(id: string, column?: vscode.ViewColumn): Promise<boolean> {
    const owner = this.owner(id);
    const show = async () => {
      await this.reveal(owner!, column);
      return true;
    };
    if (owner?.panel || (owner === this.sidebar && this.sidebarOpened)) return show();
    for (const { tabs, viewColumn } of vscode.window.tabGroups?.all ?? []) {
      const at = tabs.findIndex((tab) => this.tabChat(tab) === id);
      const group = EDITOR_GROUPS[viewColumn - 1];
      if (at < 0 || !group) continue;
      // The tab API can't bring a tab up, and the command that does works on the group in use.
      await vscode.commands.executeCommand(`workbench.action.focus${group}EditorGroup`);
      await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', at);
      return true;
    }
    // At work with no tab at all. Asked before the tabs, it would get a second one beside the tab not loaded yet.
    return owner && this.openHere(owner) ? show() : false;
  }

  /** Goes to a chat wherever it is open (P01S34 D11), or opens it here. Only for a click by the user. */
  private async goTo(session: ChatSession, id: string, still: () => boolean): Promise<void> {
    if (await this.showHere(id, session.panel?.viewColumn)) return;
    const { windows } = this.store;
    const open = (await windows?.windows())?.filter((w) => !w.mine) ?? [];
    // A tab that is loaded beats one that isn't: it is the page used last.
    const there = open.find((w) => w.chats.includes(id)) ?? open.find((w) => w.tabs.includes(id));
    if (!still()) return;
    if (!there) return this.openChat(session, id, false);
    const number = this.store.numbers!.get(id)!;
    const words = t().host.chats;
    if (!await windows!.show(there.id, id)) return void vscode.window.showInformationMessage(words.silent(number));
    if (!there.place || !await this.raise(there.place)) void vscode.window.showInformationMessage(words.ready(number));
  }

  /** Puts the window with this folder or workspace in front. False while this one keeps the focus. */
  private async raise(place: string): Promise<boolean> {
    const own: vscode.Disposable[] = [];
    const left = new Promise<boolean>((done) => {
      const timer = setTimeout(() => done(false), 1500);
      own.push(new vscode.Disposable(() => clearTimeout(timer)), vscode.window.onDidChangeWindowState((s) => { if (!s.focused) done(true); }));
    });
    try {
      // VS Code goes to the window that has it open. If that one just closed, a new window is better than replacing this one.
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.parse(place), { forceNewWindow: true, noRecentEntry: true });
      return !vscode.window.state.focused || await left;
    } catch {
      return false;
    } finally { own.forEach((d) => d.dispose()); }
  }

  private telegramTarget(session: ChatSession): BridgeTarget {
    const id = session.orch.conversation.id;
    return {
      state: () => this.viewState(session),
      post: async (m) => {
        if (!this.sessions.has(session) || session.orch.conversation.id !== id) return;
        if (session === this.sidebar) this.sidebarTouched = true;
        const result = this.handle(session, m, true);
        if (!this.store.shared && RUNS_AGENTS.has(m.type)) void result.catch((e) => this.log.error(`telegram: ${String(e)}`));
        else await result;
      },
    };
  }

  /**
   * Opens the add-member wizard. From a chat (`origin`), the new member's @name goes into that chat's input once it is
   * saved and on; from the command palette or the settings, into the side bar's chat, which is shown first.
   */
  addMember(origin?: ChatSession, ui: WizardUi = quickInputUi()): Promise<void> {
    this.adding ??= this.runAddMember(origin, ui).finally(() => (this.adding = undefined));
    return this.adding;
  }

  private runCheck(d: CliDescriptor, path: string, signal: AbortSignal, onStage: (stage: CheckStage, state: 'running' | CheckStep) => void) {
    return checkCli(d, path, { signal, log: this.logger(), onStage });
  }

  /** Checks a member's CLI again, all of it (P01S32C02 D11). Its card and what it is given follow the result at once. */
  private async recheck(id: AgentId): Promise<void> {
    const adapter = this.adapters[id];
    if (!(adapter instanceof AcpAgentAdapter) || this.checking.has(id)) return;
    const s = t().descriptors;
    const name = agentName(id);
    this.checking.add(id);
    this.scheduleEmit();
    try {
      await this.checks.load();
      const target = await adapter.target();
      if ('error' in target) return void vscode.window.showErrorMessage(`${name}: ${target.error}`);
      const { descriptor, path } = target;
      const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: s.checking(name), cancellable: true }, (progress, token) => {
        const stop = new AbortController();
        token.onCancellationRequested(() => stop.abort());
        return this.runCheck(descriptor, path, stop.signal, (stage, state) => state === 'running' && progress.report({ message: stageName(stage) }));
      });
      if (!result) return;
      if ('error' in result) return void vscode.window.showErrorMessage(`${name}: ${result.error}`);
      await this.checks.save(descriptor.id, path, result.check);
      await this.refreshAgents();
      const can = ACCESS.filter((a) => !this.adapters[id]?.barred?.(a)).map((a) => t().composer.autonomy[a].label);
      void vscode.window.showInformationMessage(s.checked(name, can));
    } finally {
      this.checking.delete(id);
      this.scheduleEmit();
    }
  }

  /**
   * A member just added can't work with this chat's access: the user says whether the chat changes to one it can. That is
   * for this chat only: new ones start from what they did. A brainstorm's access is one setting for every chat, so there
   * the user is told where to change it.
   */
  private async settleAccess(id: AgentId, chat: ChatSession, ui: WizardUi): Promise<void> {
    const adapter = this.adapters[id];
    const now = shownAutonomy(chat.prefs, this.discussionAutonomy());
    const can = ACCESS.filter((a) => !adapter?.barred?.(a));
    if (can.length === ACCESS.length || !can.length || can.includes(now)) return;
    const s = t().descriptors;
    const label = (a: Autonomy) => t().composer.autonomy[a].label;
    if (chat.prefs.mode === 'brainstorm') return void vscode.window.showInformationMessage(s.talkAccess(agentName(id), label(now), can.map(label)));
    const picked = await ui.pick<Autonomy>({
      step: 5, canBack: false, placeholder: s.pickAccess(agentName(id), label(now)),
      items: [{ label: s.keep(label(now)), value: now }, ...can.map((a) => ({ label: s.change(label(a)), value: a }))],
    });
    if (picked !== undefined && picked !== BACK && picked !== now) await chat.setPrefs({ ...chat.prefs, autonomy: picked }, undefined, true);
  }

  private async runAddMember(origin: ChatSession | undefined, ui: WizardUi): Promise<void> {
    const s = t().addMember;
    await this.checks.load();
    const locations = localLocations(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
    const originChat = origin ?? this.target;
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
        // Only the user's own descriptor knows better how to ask than Harness does.
        const own = this.checks.loaded(d.id);
        return probeCli(d, file, signal, undefined, own?.source === 'user' ? own.descriptor.versionArgs : undefined);
      },
      descriptors: this.checks,
      lastCheck: (d, path, version) => this.checks.valid(d, path, version),
      check: (...args) => this.runCheck(...args),
      saveCheck: (d, path, check) => this.checks.save(d.id, path, check),
      identifyOpenCode: (path, version, signal) => new OpenCodeAdapter('opencode', () => ({ path }), this.logger()).probe(signal, version),
      list: (d, file, signal) => listCliEntries(d, file, vscode.workspace.isTrusted ? locations : { ...locations, workspace: undefined }, signal),
      bridge: (action, id) => action === 'draft' ? this.draftBridge(id, originChat) :
        action === 'open' ? this.openBridgeGuide(id) : this.copyOnboarding(id),
      agents: (path, home, signal) => new OpenCodeAdapter('opencode', () => ({ path, home }), this.logger()).agentChoices(signal, 10_000),
      taken: mentionTaken,
      // As the member's own menu shows it: one who stands in because nobody else is there counts too.
      someoneAutoPicked: () => this.available().some((id, _, team) => autoPicks(id, team)),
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
      await this.settleAccess(member.id, originChat, ui);
      // Its card is usable now: it should know from the start what quota the CLI has (OpenCode: none).
      void this.refreshLimits([member.id], true);
    }
    void this.refreshAgents();
    return this.toInput({ type: 'mention', name: member.label }, origin);
  }

  /** Puts an @name or a draft into the input of the chat it came from, or else of the side bar's chat, shown first. */
  private async toInput(message: InputMessage, origin?: ChatSession): Promise<void> {
    // The tab that asked, if it is still open; its own draft takes the text.
    const view = origin && this.sessions.has(origin) ? origin.webview : undefined;
    if (view) return void view.postMessage(message satisfies ToWebview);
    this.pendingInput = message;
    await vscode.commands.executeCommand('harness.chat.focus');
    this.deliverMention();
  }

  /** Hands a waiting @name or draft to the side bar's chat, once its view has loaded. */
  private deliverMention(): void {
    const view = this.sidebar.webview;
    if (!this.pendingInput || !view || !this.readyViews.has(view)) return;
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
  async draftBridge(brand?: string, origin?: ChatSession): Promise<void> {
    // Run from the command palette, the draft belongs to the chat the user was last in: `target`, which follows the
    // focus. An editor tab stays active while the side bar has the focus, so its `active` can't tell them apart.
    // Taken before the picker opens, which moves the focus.
    origin ??= this.target;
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

  private replaceSnapshot(session: ChatSession, chat: Conversation): void {
    const blocked = !!this.store.blocked(chat);
    this.telegram.imported(chat.id, chat.messages.map(m => m.id));
    session.orch.load(chat, blocked);
  }

  private async refreshShared(): Promise<void> {
    const shared = this.store.shared;
    if (!shared) return;
    for (const session of this.sessions) {
      const chat = session.orch.conversation;
      if (session.orch.running || shared.owns(chat.id)) continue;
      const fresh = await this.store.updated(chat);
      if (session.orch.conversation !== chat || session.orch.running || shared.owns(chat.id)) continue;
      if (fresh) this.replaceSnapshot(session, fresh);
      else if (session.orch.snapshot && !this.store.blocked(chat)) {
        this.replaceSnapshot(session, chat);
      }
    }
    this.scheduleEmit();
  }

  private tabChat(tab: vscode.Tab) {
    if ((tab.input as { viewType?: string } | undefined)?.viewType !== 'mainThreadWebview-harness.panel') return;
    const n = Number(/^#([1-9]\d*) /.exec(tab.label)?.[1]);
    return Number.isSafeInteger(n) ? this.store.numbers?.id(n) : undefined;
  }

  private tabChats(): string[] {
    return (vscode.window.tabGroups?.all ?? []).flatMap(group => group.tabs.flatMap(tab => this.tabChat(tab) ?? []));
  }

  private openHere(session: ChatSession): boolean {
    return !!session.panel || (session === this.sidebar && this.sidebarOpened) || session.orch.running;
  }

  private async handle(session: ChatSession, m: ToHost, phone = false): Promise<void> {
    const view = session.webview;
    const chatId = session.orch.conversation.id;
    const at = m.type === 'send' && m.at && Number.isSafeInteger(m.at) && m.at <= Date.now() ? m.at : Date.now();
    if (m.type === 'job') {
      if (!phone && view && m.chat === chatId && !this.closing && this.desk) {
        if (m.action === 'open') {
          const target = this.desk.destination(chatId, m.job);
          if (target) await this.goTo(session, target, () => !this.closing && session.webview === view && session.orch.conversation.id === chatId);
        } else await this.desk.action(chatId, m.job, m.action).catch(() => this.log.warn('Job unavailable'));
      }
      return this.scheduleEmit(session);
    }
    if (this.desk && vscode.workspace.isTrusted) {
      if (!phone && m.type === 'unqueue' && this.desk.view(chatId).queue.some(q => q.id === m.id))
        return this.desk.action(chatId, m.id, 'withdraw');
      if (!phone && view && (m.type === 'answerQuestion' || m.type === 'stop') && this.store.blocked(session.orch.conversation) === 'busy') {
        await this.desk.forward(session.orch.conversation, m).catch(() => this.log.warn('Job unavailable'));
        return this.scheduleEmit(session);
      }
      if (m.type === 'stop' && !m.turn && (!m.chat || m.chat === chatId)) {
        const run = session.orch.conversation.messages.find(x => x.jobRun && x.status === 'streaming' &&
          (!m.only || m.only.includes(x.id)) && (!m.runs || m.runs.includes(x.id)));
        // Telegram's existing stop can end a local turn. Record that intent before aborting the CLI.
        if (run?.jobRun && session.job === run.jobRun.id)
          return this.desk.stop(chatId, run.jobRun.id, ['do','nudge','talk','on','his'].includes(run.jobRun.role) ? 'there' : 'here');
      }
    }
    if (m.type === 'listChats' || m.type === 'lookupChats' || m.type === 'revealChat' || m.type === 'stopChat') {
      if (phone || !view) return;
      const { project, chat } = m;
      const attached = () => !this.closing && session.webview === view && session.orch.conversation.id === chat;
      const current = () => attached() && this.store.matches(project);
      if (!attached()) return;
      if (m.type === 'listChats') {
        const reply: Extract<ToWebview, { type: 'chatMenu' }> = { type: 'chatMenu', project, chat, request: m.request, rows: [] };
        try {
          const menu = await this.store.chatMenu(chat, project);
          if (menu.unreadable) reply.unreadable = true;
          reply.rows = menu.rows.map(({ number, name, running, open }) => ({
            number, name, state: running ? 'running' : open ? 'open' : 'closed',
          }));
        } catch {
          // Treating a failed lookup as an empty menu would let Enter send the draft.
          reply.unreadable = true;
        }
        if (attached()) void view.postMessage(reply);
        return;
      }
      if (!current()) return;
      if (m.type === 'stopChat') {
        const id = this.store.numbers?.id(m.number);
        const result = id && id !== chat && this.desk && Number.isSafeInteger(m.at) && m.at > 0
          ? await this.desk.stopAcross(id, Math.min(m.at, Date.now())).catch(() => 'pending' as const)
          : 'idle';
        if (current()) void view.postMessage({ type: 'chatStopped', project, chat, request: m.request, result } satisfies ToWebview);
        return;
      }
      if (m.type === 'lookupChats') {
        const names = this.store.chatNames(chat, m.numbers);
        void view.postMessage({ type: 'chatNames', project, chat, request: m.request, names } satisfies ToWebview);
      } else {
        const id = this.store.numbers?.id(m.number);
        if (!id || id === chat) return;
        await this.goTo(session, id, current);
      }
      return;
    }
    if (m.type === 'searchHistory') return !phone && view ? this.search.start(view, m) : undefined;
    if (m.type === 'historyLocated') return phone ? undefined : this.search.located(session, m.token);
    if (m.type === 'openHistoryHit') {
      if (phone || !view) return;
      await this.search.open(view, m, () => this.owner(m.id)?.orch.conversation, async saved => {
        if (session.webview !== view) return;
        await this.openChat(session, m.id, false, saved);
        return this.owner(m.id);
      });
      return this.scheduleEmit();
    }
    if (m.type === 'syncHistory') return this.store.refresh();
    if (m.type === 'historyAction') {
      if (phone) return;
      await manageHistory(this.store, m, {
        current: () => this.owner(m.id)?.orch.conversation,
        replace: chat => this.replaceSnapshot(this.owner(m.id)!, chat),
        deleted: () => this.owner(m.id)?.load(),
        closed: () => !!this.closing,
      });
      return this.scheduleEmit();
    }
    const shared = this.store.shared;
    if (!shared) return this.dispatch(session, m, phone, at);
    await this.store.ready;
    if (phone && m.type === 'openChat') {
      await shared.refresh();
      if (shared.reason(m.id) || !this.store.list().some(entry => entry.id === m.id)) return this.telegram.historyBusy();
    }
    const writing = RUNS_AGENTS.has(m.type) || m.type === 'retrySave' || m.type === 'stop' || m.type === 'unqueue' || m.type === 'answerQuestion' || m.type === 'returnedReceived'
      || m.type === 'sendQueued' || m.type === 'retract';
    if (!writing) return this.dispatch(session, m, phone, at);
    const id = session.orch.conversation.id;
    return this.store.command(id, async started => {
      const chat = session.orch.conversation;
      const deny = () => {
        if (phone) return this.telegram.historyBusy();
        if (m.type === 'send' || m.type === 'nativeCommand') void session.webview?.postMessage({ type: 'historyRejected', text: m.text } satisfies ToWebview);
        void vscode.window.showWarningMessage(t().host.shared[this.store.blocked(chat) ?? 'busy']);
        this.scheduleEmit();
      };
      if (this.closing || chat.id !== id) return deny();
      const dispatch = async (current = chat) => {
        const running = session.orch.running;
        const result = this.dispatch(session, m, phone, at);
        started();
        try { await result; }
        finally {
          // A fresh run can start while the previous writer is flushing. Its queued work needs the lease too.
          if (!running) {
            while (session.orch.conversation === current && (session.orch.running || (!this.closing && session.orch.holding))) {
              await new Promise(resolve => setTimeout(resolve, 50));
            }
          }
          if (!session.orch.running) await session.flush();
          await this.store.drain();
        }
      };
      if (shared.holds(chat)) return shared.nested(chat, dispatch);
      if (m.type === 'stop' || m.type === 'unqueue' || m.type === 'answerQuestion' || m.type === 'sendQueued') {
        if (this.store.blocked(chat)) return deny();
        return;
      }
      let entered = false;
      const ok = await this.store.use(chat, async latest => {
        if (session.orch.conversation !== chat || this.closing || !this.sessions.has(session)) return;
        if (latest !== chat || session.orch.snapshot) this.replaceSnapshot(session, latest);
        entered = true;
        await dispatch(latest);
      });
      if (!ok || !entered) return deny();
      this.scheduleEmit();
    }, phone && RUNS_AGENTS.has(m.type) ? e => this.log.error(`telegram: ${String(e)}`) : undefined);
  }

  private async dispatch(session: ChatSession, m: ToHost, phone: boolean, at: number): Promise<void> {
    if (!vscode.workspace.isTrusted && RUNS_AGENTS.has(m.type)) return this.emit(session);
    if (m.type === 'answerQuestion') {
      if (!phone && vscode.workspace.isTrusted && !session.orch.members.answer(m.cardId, m.reply)) {
        session.orch.questions.answer(m.cardId, m.reply);
      }
      return;
    }
    switch (m.type) {
      case 'ready':
        if (session.webview) this.readyViews.add(session.webview);
        if (session === this.sidebar) this.requestDraft?.();
        if (session === this.sidebar) this.deliverMention();
        void this.refreshLimits();
        return this.emit(session);
      case 'focus': return this.focused(session);
      case 'sidebarDraft':
        if (session === this.sidebar) this.takeDraft?.(m.draft);
        return;
      case 'draftReceived':
        session.incomingDraft = undefined;
        return;
      case 'returnedReceived':
        return session.received(m.ids);
      case 'dropChatMissing':
        session.chatMissing = false;
        return this.scheduleEmit(session);
      case 'send': case 'stop': case 'review': case 'fix': case 'rerun': case 'debate': case 'continueTeam': case 'unqueue': case 'sendQueued': case 'retract':
        return session.run(m, phone, at);
      case 'listCommands':
        return this.postCommands(session, m.agent, (['readonly', 'auto', 'full'] as const).find((a) => a === m.autonomy) ?? 'readonly');
      case 'nativeCommand': {
        session.usePrefs(m.prefs);
        // Typed in a chat this tab no longer shows (e.g. switched from the phone): it goes nowhere.
        if (m.chat !== session.orch.conversation.id) return void vscode.window.showWarningMessage(t().commands.otherChat);
        // Not queued behind other work: the orchestrator refuses it while this member is busy. The list is read
        // again now, so a command or skill removed since the menu opened is not sent as a prompt.
        const lookup = (autonomy: Autonomy) =>
          this.commandsOf(m.agent, autonomy).then(
            (list) => ({ command: list.find((c) => c.name === m.name) }),
            (e) => ({ error: e instanceof Error ? e.message : String(e) }),
          );
        session.begin(phone, at);
        return session.orch.nativeCommand(m.text, m.agent, m.name, m.args, lookup, m.prefs);
      }
      case 'prefs': return session.setPrefs(m.prefs, m.picked);
      case 'moreHistory':
        session.historyPages[m.section === 'pinned' || m.section === 'archived' ? m.section : 'recent']++;
        return this.scheduleEmit();
      case 'retrySave':
        if (m.id === session.orch.conversation.id) return this.store.retry(session.orch.conversation, session.kind === 'sidebar');
        return;
      case 'newChat':
        if (phone) return session.load();
        return this.newChat(session);
      case 'openChat': return this.openChat(session, m.id, phone);
      case 'resetQuota':
        this.clearExhausted(m.agent);
        return this.refreshLimits([m.agent], true);
      case 'openFile':
        return this.openFile(session, m.path, m.exact);
      case 'openLink':
        return this.openLink(session, m.url);
      case 'copy':
        return vscode.env.clipboard.writeText(m.text);
      case 'discussionAutonomy': {
        // Write where the value comes from: a workspace value would hide a change to the user settings.
        const cfg = vscode.workspace.getConfiguration('harness');
        const where = cfg.inspect('brainstorm.autonomy')?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
        return cfg.update('brainstorm.autonomy', m.autonomy, where);
      }
      case 'sendMode':
        return vscode.workspace.getConfiguration('harness').update('sendMode', m.mode, vscode.ConfigurationTarget.Global);
      case 'look':
        return this.setLook(m.agent, m.change);
      case 'pickAvatar':
        return this.pickAvatar(m.agent);
      case 'resetLook':
        return this.resetLook(m.agent, m.part);
      case 'memberAgents':
        return this.sendCliAgents(m.agent, session);
      case 'setMemberAgent':
        return this.setCliAgent(m.agent, m.permission, m.cliAgent, session);
      case 'recheck':
        return this.recheck(m.agent);
      case 'setAutoPick':
        return this.writeMember(m.agent, (at) => saveAutoPick(m.agent, at, m.on), session);
      case 'command':
        if (m.command === 'settings') await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:DimitriyKuschel.harness');
        if (m.command === 'refresh') await this.refreshAgents();
        if (m.command === 'limits' || m.command === 'refresh') await this.refreshLimits(this.available(), true);
        if (m.command === 'log') this.log.show();
        if (m.command === 'trust') await vscode.commands.executeCommand('workbench.trust.manage');
        if (m.command === 'telegram') await this.telegram.connect();
        if (m.command === 'addMember') await this.addMember(session);
        return;
    }
  }

  /** Files for the composer: dropped, pasted or picked from a reply. Only the view that asked gets the paths: it puts them into its draft. */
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
    if (m.image && vscode.workspace.isTrusted) {
      try {
        const path = await pickedImage(m.image, cwd);
        if (path) paths.add(path);
        else void vscode.window.showWarningMessage(t().host.fileNotFound(m.image));
      } catch (e) {
        this.log.error(`attachment ${m.image}: ${String(e)}`);
        void vscode.window.showWarningMessage(t().host.attachSkipped(m.image));
      }
    }
    // Always answer, even with nothing: the view holds its message back until its attachments have settled.
    const msg: ToWebview = { type: 'attached', id: m.id, paths: [...paths] };
    void webview.postMessage(msg);
  }

  /**
   * Shows the one file a picture or player in a chat stands for, or nothing when none or several fit (P01S33 D4, D5).
   * `name`: what the view calls it, from the project root, or as written when that is a whole path.
   * What takes a search of the project gets a first answer at once, `pending`, so the pictures after it don't wait.
   */
  private async showFile(session: ChatSession, chat: string, path: string, show: (file?: string, name?: string, pending?: boolean) => Promise<void>): Promise<void> {
    const { id, messages } = session.orch.conversation;
    const safe = vscode.workspace.isTrusted && !!previewPath(path, this.cwd());
    // The view may still show the chat this tab has just left: what that one named is no longer at hand.
    const near = safe ? await this.files.named(path, this.cwd(), id === chat ? messages : []) : [];
    // Checked again: where the path led may be a share that may not be read unasked.
    const only = ([file, ...more]: string[]) =>
      file && !more.length && previewPath(file, this.cwd()) ? show(file, isAbsolute(path) ? path : promptPath(file, this.cwd())) : show();
    if (!safe || id !== chat || near.length || isAbsolute(path)) return only(near);
    await show(undefined, undefined, true);
    const found = await this.files.find(path);
    await (this.lateShow = this.lateShow.catch(() => {}).then(() => only(found)));
  }

  /** Pictures for the view that asked. Every path gets an answer, so the view stops waiting for the ones without a picture. */
  private async previews(session: ChatSession, webview: vscode.Webview, m: Extract<ToHost, { type: 'preview' }>): Promise<void> {
    const cwd = this.cwd();
    await Promise.all(m.paths.map((path) => this.showFile(session, m.chat, path, async (found, file, pending) => {
      const data = (found && await imagePreview(found, cwd, (file) => this.media.still(file))) || '';
      await webview.postMessage({ type: 'previews', chat: m.chat, pending, items: [{ path, data, file }] } satisfies ToWebview);
    })));
  }

  /** What a player in the chat asks for first. Files are found the same way as pictures. */
  private lookMedia(session: ChatSession, webview: vscode.Webview, m: Extract<ToHost, { type: 'lookMedia' }>): Promise<void> {
    return this.showFile(session, m.chat, m.path, async (file, name, pending) => {
      const look = file ? await this.media.look(file) : 'missing';
      const saved = this.context.globalState.get<Volumes>(VOLUMES);
      const key = file && volumeKey(file);
      const volume = key ? { key, ...startVolume(saved, key, vscode.workspace.getConfiguration('harness').get('media.defaultVolume')) } : undefined;
      await webview.postMessage({ type: 'mediaLook', chat: m.chat, path: m.path, pending, file: name, look, volume } satisfies ToWebview);
    });
  }

  private async openMedia(webview: vscode.Webview, m: Extract<ToHost, { type: 'openMedia' }>): Promise<void> {
    const file = vscode.workspace.isTrusted ? previewPath(m.path, this.cwd()) : undefined;
    for (const { webview: other } of this.sessions) if (other !== webview) void other?.postMessage({ type: 'stopMedia' } satisfies ToWebview);
    const source = file ? await this.media.open(webview, m.id, file, m.request) : 'missing';
    if (source) await webview.postMessage({ type: 'mediaSource', id: m.id, source } satisfies ToWebview);
  }

  /** Kept with VS Code rather than in the panel, so that every chat and window plays a file as loud as last time. */
  private saveVolume(from: vscode.Webview, path: string, volume: Volume): void {
    const file = vscode.workspace.isTrusted ? previewPath(path, this.cwd()) : undefined;
    if (!file || !(volume.level >= 0 && volume.level <= 1)) return;
    const key = volumeKey(file);
    const own = { level: volume.level, muted: !!volume.muted };
    void this.context.globalState.update(VOLUMES, rememberVolume(this.context.globalState.get<Volumes>(VOLUMES), key, own));
    // The view that made the change has it already: an echo would pull a slider being dragged back a step.
    for (const { webview } of this.sessions) {
      if (webview && webview !== from) void webview.postMessage({ type: 'mediaVolumes', key, volume: own } satisfies ToWebview);
    }
  }

  /** A member's commands for the workspace folder, read from its CLI each time: skills come and go. */
  private commandsOf(agent: AgentId, autonomy: Autonomy): Promise<NativeCommand[]> {
    const adapter = this.adapters[agent];
    if (!adapter?.listCommands) return Promise.reject(new Error(t().commands.unsupported(agentName(agent))));
    return adapter.listCommands(this.cwd(), autonomy);
  }

  /**
   * Only the tab that opened the menu gets the list: another may be in another member's menu. It is for the access
   * asked with: a list for another one is not used there (P01S16C02 D0).
   */
  private async postCommands(session: ChatSession, agent: AgentId, autonomy: Autonomy): Promise<void> {
    const msg: ToWebview = await this.commandsOf(agent, autonomy).then(
      (commands) => ({ type: 'commands', agent, autonomy, commands }),
      (e) => ({ type: 'commands', agent, autonomy, error: e instanceof Error ? e.message : String(e) }),
    );
    void session.webview?.postMessage(msg);
  }

  private scheduleEmit(session?: ChatSession): void {
    if (this.closing) return;
    if (session) this.dirty.add(session);
    else for (const s of this.sessions) this.dirty.add(s);
    this.updateStatusItem();
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = undefined;
      // Visibility throttles frames, not the roster. Publish one set for the whole window.
      if (this.store.windows) {
        const ids: string[] = [];
        for (const s of this.sessions) {
          const id = s.orch.conversation.id;
          // A detached job still has a writer but no tab. Don't count it as a second open copy.
          if (this.openHere(s) && (!s.job || s.panel || s === this.sidebar && this.sidebarOpened) && this.store.numbers?.get(id)) ids.push(id);
        }
        void this.store.windows.update(ids, this.tabChats());
      }
      for (const s of this.dirty) {
        this.emit(s);
        this.releaseIdle(s);
      }
      this.dirty.clear();
      this.telegram.notify();
    }, 50);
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
    this.emitAll();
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
    this.emitAll();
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
    this.emitAll();
  }

  private async removeAvatar(name: string | undefined): Promise<void> {
    if (!name) return;
    await vscode.workspace.fs.delete(vscode.Uri.joinPath(this.avatarDir, basename(name))).then(undefined, () => undefined);
  }

  private emitAll(): void {
    for (const session of this.sessions) this.emit(session);
    this.telegram.notify();
  }

  private readonly channels = new WeakMap<vscode.Webview, ViewChannel>();

  private channel(webview: vscode.Webview): ViewChannel {
    let channel = this.channels.get(webview);
    if (!channel) this.channels.set(webview, (channel = new ViewChannel()));
    return channel;
  }

  private postState(webview: vscode.Webview, state: ViewState): void {
    const channel = this.channel(webview);
    const frame = channel.frame(state);
    if (!frame) return;
    // Hidden views can refuse a post. The next update or visibility check will send a fresh snapshot.
    void webview.postMessage(frame).then((sent) => { if (!sent) channel.reset(); }, () => channel.reset());
  }

  private emit(session: ChatSession): void {
    this.label(session);
    const { webview, prefs } = session;
    if (!webview) return;
    // Out of view, even working out what changed is wasted CPU (P01S35 D4).
    if (this.unseen.has(webview) && !this.channel(webview).owes({ conversation: session.orch.conversation, prefs, returned: this.returned(session) })) return;
    this.postState(webview, { ...this.viewState(session, true), looks: this.lookViews(webview) });
  }

  /** Notes whether a page is in view. Once it is again, it gets everything it missed at once. */
  private sight(webview: vscode.Webview, visible: boolean, session: ChatSession): void {
    if (visible !== this.unseen.has(webview)) return;
    if (!visible) return void this.unseen.add(webview);
    this.unseen.delete(webview);
    this.emit(session);
  }

  /** Messages on their way back to the input, unless another window has the chat. */
  private returned(session: ChatSession): NonNullable<ViewState['returned']> {
    return this.store.blocked(session.orch.conversation) ? [] : session.orch.returned;
  }

  /** What each tab's icon shows now, so that it is set only when it changes. */
  private readonly icons = new WeakMap<vscode.WebviewPanel, string>();

  /** A team tab's title and icon (P01S34 D4), kept up to date whether or not the tab is in view. */
  private label(session: ChatSession): void {
    const { panel } = session;
    if (!panel) return;
    const conv = session.orch.conversation;
    const number = this.store.numbers?.get(conv.id);
    const { running } = session.orch;
    const jobs = this.desk?.label(session);
    const title = tabTitle(conv, { jobs, number, running, untitled: PANEL_TITLE, words: t().host.tabStatus });
    if (panel.title !== title) panel.title = title;
    const icon = tabIcon(tabStatus(conv, running), number, jobs);
    // Every color has a light and a dark half, so one of the two pictures tells whether either changed.
    if (this.icons.get(panel) === icon.light) return;
    this.icons.set(panel, icon.light);
    const uri = (svg: string) => vscode.Uri.parse(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
    panel.iconPath = { light: uri(icon.light), dark: uri(icon.dark) };
  }

  /** A chat's number, for the desktop's own views: the phone keeps showing chats by their first message. */
  private numbered<T extends { id: string }>(row: T): T & { number?: number } {
    const number = this.store.numbers?.get(row.id);
    return number ? { ...row, number } : row;
  }

  private viewState(session: ChatSession, desktop = false): ViewState {
    const page = desktop ? this.store.page(session.historyPages) : { history: this.store.list().slice(0, 100) };
    const busy = session.orch.busyAgents();
    const background = session.orch.backgroundRunning();
    const returned = this.returned(session);
    const relay = desktop && this.desk?.view(session.orch.conversation.id);
    const historyBlock = desktop ? this.store.blocked(session.orch.conversation) : undefined;
    const away = historyBlock === 'busy' && this.desk?.away(session.orch.conversation);
    const team = this.available();
    return {
      ...(session.chatMissing && { chatMissing: true }),
      ...(session.incomingDraft && { incomingDraft: session.incomingDraft }),
      ...(returned.length && { returned }),
      conversation: session.orch.conversation,
      historyBlock, ...(away && { away }),
      historyFocus: desktop ? this.search.target(session, session.orch.conversation.id) : undefined,
      historyProblem: desktop && this.store.shared?.problem,
      ...(desktop && { number: this.store.numbers?.get(session.orch.conversation.id) }),
      ...(desktop && this.store.numbers?.broken && { numbersBroken: true }),
      externalHistory: !desktop && !!this.store.blocked(session.orch.conversation),
      saveStatus: desktop ? this.store.saveStatus(session.orch.conversation.id) : undefined,
      ...page,
      ...(desktop && { historyRunning: [...this.sessions].filter(item => item.orch.running).map(item => item.orch.conversation.id) }),
      history: desktop ? page.history.map((e) => this.numbered(this.owner(e.id)?.orch.running ? { ...e, running: true } : e)) : page.history,
      ...(!this.looked && { checking: true }),
      agents: AGENT_IDS.filter((id) => this.shown(id)).map((id) => ({
        id,
        label: agentName(id),
        installed: !!this.statuses[id]?.installed,
        enabled: this.isEnabled(id),
        ...(session.prefs.agents && !session.prefs.agents.includes(id) && { excluded: true }),
        version: this.statuses[id]?.version,
        error: this.statuses[id]?.error,
        limits: this.limits[id],
        busy: busy.has(id),
        ...(background[id] && { background: background[id] }),
        models: this.modelChoices(id),
        efforts: this.adapters[id]?.modelEfforts?.(),
        ...(this.adapters[id] instanceof OpenCodeAdapter && { cliAgents: cliAgentsOf(this.extra.get(id)) }),
        commands: !!this.adapters[id]?.listCommands,
        ...(!isBuiltIn(id) && { autoPick: autoPicks(id, team) }),
        ...this.accessView(id),
      })),
      running: session.orch.running || !!away,
      ...(session.orch.stopping && { stopping: true }),
      ...(relay && Object.keys(relay.jobs).length && { jobs: relay.jobs }),
      queue: [...session.queue.filter((q) => desktop || !q.handoff).map((q) => ({
        id: q.id, text: q.text,
        ...(desktop && q.recipients && { recipients: q.recipients }),
        ...(q.handoff && { handoff: true }),
      })), ...(relay ? relay.queue : [])],
      prefs: session.prefs,
      workspace: vscode.workspace.workspaceFolders?.[0]?.name,
      trusted: vscode.workspace.isTrusted,
      locale: locale(),
      telegram: this.telegram.view(),
      discussionAutonomy: this.discussionAutonomy(),
      sendMode: vscode.workspace.getConfiguration('harness').get<string>('sendMode') === 'steer' ? 'steer' : 'queue',
      ...(extraMembers().length && { extraMembers: extraMembers() }),
    };
  }

  /** What the member's CLI may do, for a member whose CLI had to be checked. */
  private accessView(id: AgentId): Pick<AgentView, 'barred' | 'cliAccess'> {
    const adapter = this.adapters[id];
    if (!(adapter instanceof AcpAgentAdapter)) return {};
    const barred = Object.fromEntries(ACCESS.flatMap((a) => { const b = adapter.barred(a); return b ? [[a, b.why]] : []; }));
    return { barred, cliAccess: { ...adapter.view(), ...(this.checking.has(id) && { checking: true }) } };
  }

  private discussionAutonomy(): Autonomy {
    const v = vscode.workspace.getConfiguration('harness').get<string>('brainstorm.autonomy', 'readonly');
    return v === 'auto' || v === 'full' ? v : 'readonly';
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
    // A member the user added is off until its own entry turns it on.
    if (!isBuiltIn(id)) return this.extra.get(id)?.enabled === true;
    return vscode.workspace.getConfiguration('harness').get<boolean>(`agents.${id}.enabled`, true);
  }

  /**
   * Whether the panel lists the member. A built-in one whose CLI this computer never had, and whose path the user left
   * alone, is no member of theirs; one that was here and can't be found now stays, with the reason.
   */
  private shown(id: AgentId): boolean {
    if (!isBuiltIn(id) || this.found.has(id)) return true;
    const path = vscode.workspace.getConfiguration('harness').inspect<string>(`agents.${id}.path`);
    return [path?.globalValue, path?.workspaceValue, path?.workspaceFolderValue].some((v) => v !== undefined && v !== path?.defaultValue);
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
    const busy = AGENT_IDS.filter((a) => [...this.sessions].some((s) => s.orch.busyAgents().has(a))).map(agentName);
    this.statusItem.text = busy.length ? `$(sync~spin) ${busy.join(', ')}` : '$(organization) AI Team';
    this.statusItem.tooltip = busy.length ? t().host.statusBusy : t().host.statusIdle;
  }

  /** Links to files (`[plan](docs/plan.md#L12)`). VS Code opens web addresses from the panel itself, after asking about sites not trusted. */
  private async openLink(session: ChatSession, url: string): Promise<void> {
    const ref = fileLink(url);
    if (ref) return this.openFile(session, ref);
  }

  /**
   * "Copy Link" in the context menu of a link or a file reference: a web address (any scheme) as written; a file as
   * the absolute path it opens, with the line it points at, so the copy names the same file wherever it is pasted.
   * A file that can't be found is copied as written.
   */
  async copyLink(context: unknown): Promise<void> {
    const { link, linkKind, chat } = (context ?? {}) as { link?: unknown; linkKind?: unknown; chat?: unknown };
    if (typeof link !== 'string' || !link) return;
    const ref = linkKind === 'file' ? link : fileLink(link);
    if (!ref) return vscode.env.clipboard.writeText(link);
    // path, path:line, path:line:col, path:line-line
    const [, file, at] = /^(.*?)((?::\d+(?:-\d+)?(?::\d+)?)?)$/.exec(ref.trim())!;
    const session = [...this.sessions].find((s) => s.orch.conversation.id === chat) ?? this.target;
    const found = await this.findFile(session, file);
    if (found === 'cancelled') return;
    await vscode.env.clipboard.writeText(found ? `${nativePath(vscode.Uri.file(found))}${at}` : ref);
  }

  /** The file a path in a chat stands for (P01S33 D1), asking the user when several fit. */
  private async findFile(session: ChatSession, file: string, exact = false): Promise<string | 'cancelled' | undefined> {
    // A picture or player on screen, or an attachment, is that file and no other of its name.
    let found: string[] | undefined = await this.files.named(file, this.cwd(), exact ? [] : session.orch.conversation.messages);
    if (!found.length && !exact && !isAbsolute(file)) found = await this.searchFor(file);
    if (!found) return 'cancelled';
    if (found.length < 2) return found[0];
    const items = found.map((path) => ({ label: promptPath(path, this.cwd()), path }));
    return (await vscode.window.showQuickPick(items, { placeHolder: t().host.whichFile(file) }))?.path ?? 'cancelled';
  }

  /** Searches the project, saying so once it takes a while; nothing when the user cancels. */
  private async searchFor(file: string): Promise<string[] | undefined> {
    const stop = new vscode.CancellationTokenSource();
    const search = this.files.find(file, stop.token);
    const slow = setTimeout(() => {
      const location = vscode.ProgressLocation.Notification;
      void vscode.window.withProgress({ location, title: t().host.findingFile(file), cancellable: true }, (_, token) => {
        token.onCancellationRequested(() => stop.cancel());
        return search;
      });
    }, SLOW_SEARCH_MS);
    const found = await search.finally(() => clearTimeout(slow));
    return stop.token.isCancellationRequested ? undefined : found;
  }

  private openFile(session: ChatSession, ref: string, exact = false): Promise<void> {
    const key = `${session.orch.conversation.id}\n${exact}\n${ref}`;
    const before = this.opening.get(key);
    if (before) return before;
    const opened = this.openNamed(session, ref, exact).finally(() => this.opening.delete(key));
    this.opening.set(key, opened);
    return opened;
  }

  private async openNamed(session: ChatSession, ref: string, exact: boolean): Promise<void> {
    // path, path:line, path:line:col, path:line-line (a range opens at its first line)
    const m = /^(.*?)(?::(\d+)(?:-\d+)?(?::(\d+))?)?$/.exec(ref.trim());
    const file = m?.[1] ?? ref;
    const line = m?.[2] ? Math.max(0, Number(m[2]) - 1) : undefined;
    const found = await this.findFile(session, file, exact);
    if (found === 'cancelled') return;
    if (!found) return void vscode.window.showWarningMessage(t().host.fileNotFound(file));
    const uri = vscode.Uri.file(found);
    // VS Code has no viewer for these, and its own player leaves most videos silent.
    if (isMedia(file) || CONVERTED_IMAGE.test(file)) {
      const opened = process.platform === 'win32' ? await openOnWindows(uri.fsPath) : await vscode.env.openExternal(uri);
      if (!opened) void vscode.window.showWarningMessage(t().host.notOpened(file));
      return;
    }
    // A picture opens in the image viewer: the text editor only says the file is binary.
    if (IMAGE_FILE.test(file)) return void (await vscode.commands.executeCommand('vscode.open', uri));
    const selection = line !== undefined ? new vscode.Range(line, 0, line, 0) : undefined;
    // Next to the chat by its column: a click can arrive before the focus does, and "beside" is then beside another editor.
    const column = session.panel?.viewColumn;
    const viewColumn = column ? column + 1 : [...this.sessions].some((s) => s.panel?.active) ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active;
    await vscode.window.showTextDocument(uri, { preview: true, selection, viewColumn });
  }

  /**
   * Stops the agents and writes what is unsaved, once: `deactivate()` waits for it, and disposing (VS Code disposes
   * the subscriptions after `deactivate()`) gets the same promise instead of writing again.
   */
  shutdown(): Promise<void> {
    return (this.closing ??= (async () => {
      // First, because a closing window may not give the rest of this much time.
      this.desk?.dispose();
      const media = this.media.dispose();
      const last = this.target.kind === 'panel' && !this.target.panel ? this.target : this.sidebar;
      await Promise.all([...this.sessions].map((s) => s.shutdown()));
      // Then the processes adapters keep between runs (Codex's app server), with no run left to need them.
      for (const adapter of Object.values(this.adapters)) adapter.dispose?.();
      await this.store.finish();
      await this.store.setLast(keptChat(last.orch.conversation) ? last.orch.conversation.id : undefined);
      this.search.dispose();
      this.files.dispose();
      await this.store.dispose();
      await media;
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

/** A file's path as the system writes it; VS Code gives a Windows drive letter in lower case. */
function nativePath(uri: vscode.Uri): string {
  return uri.fsPath.replace(/^[a-z]:/, (d) => d.toUpperCase());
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
