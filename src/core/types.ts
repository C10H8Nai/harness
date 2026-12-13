import type { Locale } from '../i18n';

export const AGENT_IDS = ['claude', 'codex', 'gemini'] as const;
export type AgentId = (typeof AGENT_IDS)[number];

export const AGENT_LABELS: Record<AgentId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
};

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const TIERS = ['trivial', 'standard', 'hard', 'critical'] as const;
export type Tier = (typeof TIERS)[number];

export const DOMAINS = ['code', 'frontend', 'design', 'research', 'writing', 'marketing', 'planning', 'data', 'other'] as const;
export type Domain = (typeof DOMAINS)[number];

/** What the agent may do in the workspace. */
export type Autonomy = 'readonly' | 'auto' | 'full';
/** How the CEO's message is handled. */
export type Mode = 'auto' | 'team' | 'brainstorm';
/**
 * Roles the CEO may hand-pick per chat (P01S08), one per mode: the owner answers unnamed messages in auto mode,
 * the lead plans and checks team work, the moderator sums up a discussion.
 */
export type Role = 'owner' | 'lead' | 'moderator';
export type PreferencePick = 'mode' | Role;
/** Spend profile: shifts the routed tier down (eco) or up (max). */
export type Profile = 'eco' | 'balanced' | 'max';

export interface ModelChoice {
  model?: string;
  effort: Effort;
}

export interface LimitWindow {
  /** 0..100 */
  usedPercent: number;
  /** Unix seconds. */
  resetsAt?: number;
}

export interface AgentLimits {
  /** `null`: the plan has no such window (Codex on Pro only has a weekly one). */
  fiveHour?: LimitWindow | null;
  weekly?: LimitWindow | null;
  /**
   * A run failed on spent quota: the agent sits out until `until` (unix seconds) whatever the windows say,
   * because the CLI's own report can disagree with the server. `null` clears it.
   */
  exhausted?: Exhaustion | null;
  updatedAt: number;
}

export interface Exhaustion {
  until: number;
  /** The CLI's error, shown to the CEO. */
  message: string;
}

export interface Usage {
  input: number;
  output: number;
  cached?: number;
}

/** A single call into an agent CLI. */
export interface RunRequest {
  prompt: string;
  cwd: string;
  model?: string;
  effort?: Effort;
  autonomy: Autonomy;
  /** Resume this agent-native session/thread. */
  sessionId?: string;
  /** Extra system instructions (only applied when a new session starts). */
  systemPrompt?: string;
  /** Ask for structured output matching this JSON schema. */
  jsonSchema?: object;
  /** One-shot call: no tools, no saved session (router, synthesis). */
  ephemeral?: boolean;
}

/** Normalised stream events emitted by every adapter. */
export type AgentEvent =
  | { kind: 'session'; id: string }
  | { kind: 'model'; model: string }
  /** `newBlock`: this text starts a new paragraph/turn, not a continuation. */
  | { kind: 'text'; delta: string; newBlock?: boolean }
  | { kind: 'tool'; id: string; name: string; detail?: string }
  | { kind: 'tool_done'; id: string; ok: boolean }
  | { kind: 'usage'; usage: Usage }
  | { kind: 'limits'; limits: AgentLimits }
  | { kind: 'error'; message: string };

export interface RunOutcome {
  ok: boolean;
  text: string;
  sessionId?: string;
  structured?: unknown;
  error?: string;
  usage?: Usage;
}

export interface AgentStatus {
  id: AgentId;
  installed: boolean;
  version?: string;
  path?: string;
  error?: string;
}

export interface AgentAdapter {
  readonly id: AgentId;
  detect(): Promise<AgentStatus>;
  run(req: RunRequest, onEvent: (e: AgentEvent) => void, signal: AbortSignal): Promise<RunOutcome>;
  /** Current subscription quota, read without a model call. */
  readLimits?(): Promise<AgentLimits | undefined>;
  /** Models the CEO can pin this agent to. */
  listModels?(): Promise<string[]>;
}

// ---- Conversation model (shared with the webview) ----

export interface ToolPart {
  type: 'tool';
  id: string;
  name: string;
  detail?: string;
  status: 'running' | 'ok' | 'error';
}
export interface TextPart {
  type: 'text';
  text: string;
}
export type Part = TextPart | ToolPart;

export interface RouteInfo {
  agent: AgentId;
  model?: string;
  effort: Effort;
  tier: Tier;
  domain?: Domain;
  autonomy: Autonomy;
  reason: string;
  via: 'mention' | 'llm' | 'heuristic' | 'system';
  /** Full model id reported by the CLI (e.g. alias "opus" → "claude-opus-5-5"). */
  resolvedModel?: string;
}

export type MessageKind = 'answer' | 'brainstorm' | 'debate' | 'synthesis' | 'review' | 'fix' | 'plan' | 'task' | 'report' | 'notice';

export type TaskStatus = 'pending' | 'running' | 'done' | 'error' | 'stopped' | 'skipped';

/** The lead's verdict after a team iteration. */
export interface TeamStatus {
  status: 'done' | 'continue' | 'blocked';
  reason: string;
}

/** One assignment from the lead's team plan. */
export interface PlanTask {
  id: string;
  title: string;
  agent: AgentId;
  domain: Domain;
  tier: Tier;
  /** Self-contained brief for the assignee. */
  task: string;
  /** Files or folders this task owns, so colleagues working in parallel don't collide. */
  scope?: string;
  /** Tasks that must finish first. */
  dependsOn: string[];
  /** The agent that started the task and ran out of quota: the new assignee is told to pick up after it. */
  takeoverFrom?: AgentId;
  /** A model the lead asked for (the CEO's pin still wins); otherwise the tier decides. */
  model?: string;
  status: TaskStatus;
  /** The message that executes the task. */
  messageId?: string;
}
export type MessageStatus = 'routing' | 'streaming' | 'done' | 'error' | 'stopped';

export interface ChatMessage {
  id: string;
  role: 'user' | 'agent' | 'system';
  agent?: AgentId;
  kind?: MessageKind;
  /** Message this one answers (user message, or the reviewed/brainstorm message). */
  replyTo?: string;
  /** Brainstorm round id: groups parallel answers and their synthesis. */
  round?: string;
  parts: Part[];
  status: MessageStatus;
  route?: RouteInfo;
  /** Short line under the header, e.g. a plan task title. */
  subtitle?: string;
  /** kind 'plan': the lead's assignments and their progress. */
  plan?: PlanTask[];
  /** kind 'task': which plan task this message executes (the plan is `replyTo`). */
  taskId?: string;
  /** kind 'task' | 'report': the brief the agent got, so the run can be repeated. */
  prompt?: string;
  /** Team runs: the CEO message that set the goal, and which iteration this belongs to. */
  goal?: string;
  iteration?: number;
  /** kind 'report': the lead's verdict. */
  teamStatus?: TeamStatus;
  usage?: Usage;
  error?: string;
  /** The run failed because the agent's subscription quota is spent. */
  outOfQuota?: boolean;
  /** Run by an agent the CEO hand-picked for its role (P01S08): a retry stays with them and nobody takes over. */
  picked?: boolean;
  /** A side question's answer (P01S04): read-only, in a CLI session of its own that is neither resumed nor kept. */
  side?: boolean;
  createdAt: number;
  endedAt?: number;
}

export interface AgentSession {
  id: string;
  /** Index of the last conversation message this agent has been shown. */
  seen: number;
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  sessions: Partial<Record<AgentId, AgentSession>>;
}

export interface Prefs {
  mode: Mode;
  profile: Profile;
  autonomy: Autonomy;
  /** Team runs keep iterating (plan → tasks → check) until the lead says the goal is reached. */
  autopilot: boolean;
  /** Models the CEO pinned: every run of that agent uses it instead of the tier's model. */
  models?: Partial<Record<AgentId, string>>;
  /** The agents this chat works with (non-empty, known ids, each once); everyone usable when absent. */
  agents?: AgentId[];
  /** Agents the CEO hand-picked for roles in this chat (P01S08); a role left out stays automatic. */
  roles?: Partial<Record<Role, AgentId>>;
}

export interface AgentView {
  id: AgentId;
  label: string;
  installed: boolean;
  /** The global switch (`harness.agents.<id>.enabled`). */
  enabled: boolean;
  /** Left out of this chat's members: `enabled` still tells about the settings. */
  excluded?: boolean;
  version?: string;
  error?: string;
  limits?: AgentLimits;
  busy: boolean;
  /** Models to pin, for the agent card's menu. */
  models: string[];
}

export interface TelegramView {
  /** `pairing`: connected, waiting for the CEO's /start; `elsewhere`: another VS Code window serves the bot. */
  state: 'off' | 'pairing' | 'on' | 'elsewhere';
  bot?: string;
  window?: string;
}

/** A message waiting for its chat to be free. Those sent ahead (P01S04) come first and keep whom they are for. */
export interface QueuedView {
  /** Given when it was queued: the view acts on this message even if the queue moved meanwhile. */
  id: string;
  text: string;
  /** Sent ahead: it runs right after the current turn. */
  priority?: boolean;
  /** Whom it goes to; a message sent ahead without a mention has none while the router is choosing. */
  to?: AgentId[];
}

export interface ViewState {
  conversation: Conversation;
  history: { id: string; title: string; updatedAt: number }[];
  agents: AgentView[];
  running: boolean;
  /** Messages the CEO sent while the team was busy, in the order they will run. */
  queue: QueuedView[];
  prefs: Prefs;
  workspace?: string;
  /** False in VS Code's Restricted Mode: agents must not run until the folder is trusted. */
  trusted: boolean;
  /** UI language, resolved by the host. */
  locale: Locale;
  telegram: TelegramView;
  /** This panel came back after a reload, but its chat no longer exists: the draft in it was written for that chat. */
  chatMissing?: boolean;
  incomingDraft?: string;
}

export function messageText(m: ChatMessage): string {
  return m.parts
    .filter((p): p is TextPart => p.type === 'text')
    .map((p) => p.text)
    .join('\n\n')
    .trim();
}
