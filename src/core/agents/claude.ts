import { homedir } from 'node:os';
import { relative, isAbsolute } from 'node:path';
import { t } from '../../i18n';
import { prompts } from '../prompts';
import type { AgentAdapter, AgentEvent, AgentLimits, AgentStatus, ContextUsage, LimitWindow, RunInbox, RunOutcome, RunRequest, Usage } from '../types';
import { type Logger, nullLogger, resolveBinary, runJsonl, runText, type StdinPipe, truncate, tryParseJson } from '../proc';
import { localTime } from '../quota';

const READONLY_COMMANDS = ['git status', 'git diff', 'git log', 'git show', 'git branch', 'ls', 'find', 'cat', 'head', 'tail', 'wc', 'rg', 'grep', 'tree', 'pwd'];
// Opening and reading pages only: clicks, typing and page scripts would act in the user's signed-in Chrome.
const READONLY_BROWSER = ['tabs_context_mcp', 'tabs_create_mcp', 'navigate', 'get_page_text', 'read_page', 'find', 'read_console_messages', 'read_network_requests'];
const READONLY_TOOLS = [
  'Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch',
  ...READONLY_COMMANDS.map((c) => `Bash(${c}:*)`),
  ...READONLY_BROWSER.map((t) => `mcp__claude-in-chrome__${t}`),
];

// Allow rules match a whole command line, so `cd x && git diff` is denied even though `git diff` alone is allowed.
const readonlyHint = (browser: boolean) => prompts().readonlyClaude(READONLY_COMMANDS.join(', '), browser);

/** Drives the official `claude` binary in print mode with stream-json output. */
export class ClaudeAdapter implements AgentAdapter {
  readonly id = 'claude' as const;
  /** The effort levels each model takes, as the CLI reports them with the model list. Empty until that has been read. */
  private efforts: Record<string, string[]> = {};

  constructor(
    private readonly binary: () => string,
    private readonly log: Logger = nullLogger,
    private readonly chrome: () => boolean = () => false,
  ) {}

  async detect(): Promise<AgentStatus> {
    const path = await resolveBinary(this.binary());
    if (!path) return { id: this.id, installed: false, error: t().cli.notFound(this.binary()) };
    try {
      const version = (await runText(path, ['--version'])).split(/\s/)[0];
      return { id: this.id, installed: true, version, path };
    } catch (e) {
      return { id: this.id, installed: false, path, error: String(e) };
    }
  }

  async run(req: RunRequest, onEvent: (e: AgentEvent) => void, signal: AbortSignal): Promise<RunOutcome> {
    const path = (await resolveBinary(this.binary())) ?? this.binary();
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
    if (req.model) args.push('--model', req.model);
    // An older model pinned from the menu may not take the tier's effort: Opus 4.6 has no xhigh, Haiku 4.5 none at all.
    const effort = req.effort && fitEffort(req.effort, req.model ? this.efforts[req.model] : undefined);
    if (effort) args.push('--effort', effort);
    if (req.sessionId) args.push('--resume', req.sessionId);
    else if (req.systemPrompt) args.push('--append-system-prompt', req.systemPrompt);
    if (req.jsonSchema) args.push('--json-schema', JSON.stringify(req.jsonSchema));

    // Print mode leaves Claude in Chrome off even when it is enabled by default for interactive sessions.
    const chrome = !req.ephemeral && this.chrome();
    if (chrome) args.push('--chrome');

    if (req.ephemeral) args.push('--no-session-persistence');
    if (req.noTools) {
      args.push('--tools', '', '--strict-mcp-config');
    } else if (req.autonomy === 'readonly') {
      args.push('--permission-mode', 'dontAsk', '--allowedTools', ...READONLY_TOOLS);
    } else if (req.autonomy === 'auto') {
      args.push('--permission-mode', 'auto');
    } else {
      args.push('--permission-mode', 'bypassPermissions');
    }

    const prompt = req.autonomy === 'readonly' && !req.noTools ? req.prompt + readonlyHint(chrome) : req.prompt;
    const state = new StreamState(req.cwd, onEvent);
    const inbox = req.inbox && new Inbox(req.inbox);
    if (inbox) args.push('--input-format', 'stream-json', '--replay-user-messages');
    const res = await runJsonl(
      path,
      args,
      { cwd: req.cwd, stdin: inbox ? userLine(prompt) : prompt, onStdin: inbox?.open, signal, log: this.log },
      (line) => {
        // The turn is over: whatever a process ended for that reason still prints doesn't change its result.
        if (inbox?.over) return;
        const ev = tryParseJson(line);
        inbox?.handle(ev);
        state.handle(ev);
      },
    );
    inbox?.close();

    if (res.aborted) return { ok: false, text: state.text, sessionId: state.sessionId, error: t().cli.stopped, context: state.context() };
    const r = state.result;
    if (r && !r.is_error && r.subtype === 'success') {
      return {
        ok: true,
        text: typeof r.result === 'string' ? r.result : state.text,
        sessionId: state.sessionId,
        structured: r.structured_output,
        usage: state.usage,
        context: state.context(),
      };
    }
    const error =
      (r && (typeof r.result === 'string' && r.is_error ? r.result : r.subtype)) ||
      lastLines(res.stderr) ||
      t().cli.exited('claude', res.code);
    return { ok: false, text: state.text, sessionId: state.sessionId, error, usage: state.usage, context: state.context() };
  }

  /** `/usage` is answered locally in print mode, without a model call. */
  async readLimits(): Promise<AgentLimits | undefined> {
    const path = await resolveBinary(this.binary());
    if (!path) return undefined;
    const out = await runText(path, ['-p', '/usage', '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config'], 30_000);
    const r = tryParseJson(out);
    return typeof r?.result === 'string' ? parseClaudeUsage(r.result) : undefined;
  }

  /**
   * The CLI has no command that lists models, but it tells the SDK which ones the account may use when it is asked
   * to initialize a session. That request is answered locally, without a model call.
   */
  async listModels(): Promise<string[]> {
    const path = await resolveBinary(this.binary());
    if (!path) return MODEL_ALIASES;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 30_000);
    let models: string[] = [];
    try {
      const stdin = JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }) + '\n';
      const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config'];
      await runJsonl(path, args, { cwd: homedir(), stdin, signal: ac.signal }, (line) => {
        const reply = tryParseJson(line);
        const found = parseClaudeModels(reply);
        if (!found.length) return;
        models = found;
        this.efforts = parseClaudeEfforts(reply);
        ac.abort();
      });
    } finally {
      clearTimeout(timer);
    }
    return models.length ? models : MODEL_ALIASES;
  }

  modelEfforts(): Record<string, string[]> {
    return this.efforts;
  }
}

/** The same answer, as model → the effort levels it takes. A model that takes none gets an empty list. */
export function parseClaudeEfforts(msg: any): Record<string, string[]> {
  const models = msg?.type === 'control_response' ? msg.response?.response?.models : undefined;
  const efforts: Record<string, string[]> = {};
  for (const m of Array.isArray(models) ? models : []) {
    if (typeof m?.value !== 'string') continue;
    efforts[m.value] = Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.filter((e: unknown) => typeof e === 'string') : [];
  }
  return efforts;
}

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];

/** The effort to pass: the requested one, or the strongest below it that the model takes. Nothing for a model that takes none. */
export function fitEffort(effort: string, levels?: string[]): string | undefined {
  if (!levels || levels.includes(effort)) return effort;
  for (let i = EFFORT_ORDER.indexOf(effort) - 1; i >= 0; i--) if (levels.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
  return undefined;
}

/** What the menu offers when the CLI can't be asked. Aliases always point at the newest model of each family. */
const MODEL_ALIASES = ['haiku', 'sonnet', 'opus', 'fable'];

/** The models in the CLI's answer to `initialize`: aliases first, then the versions that can still be chosen. */
export function parseClaudeModels(msg: any): string[] {
  const models = msg?.type === 'control_response' ? msg.response?.response?.models : undefined;
  if (!Array.isArray(models)) return [];
  // "default" is the account's own choice: the menu already has "Auto" for letting something else decide.
  const values = models.map((m) => m?.value).filter((v): v is string => typeof v === 'string' && v !== 'default');
  return [...new Set(values)];
}

/**
 * Messages written into the turn in progress (P01S04C03), as stream-json user messages. With `--replay-user-messages`
 * the CLI echoes every message it takes in (`isReplay`), the prompt too: one echoed before this turn's `result` is
 * part of the turn. Once the turn is over stdin closes, so the CLI exits. A message written but not echoed by then
 * would start another turn in the same process, so the process ends instead, and the message counts as missed only
 * once that process is gone: whoever reads it next can't run alongside it.
 */
class Inbox {
  private pipe?: StdinPipe;
  private pending: { text: string; done: (how: 'adopted' | 'missed') => void; taken?: () => void }[] = [];
  over = false;

  constructor(private readonly box: RunInbox) {}

  readonly open = (pipe: StdinPipe): void => {
    this.pipe = pipe;
    this.box.write = (text, taken) =>
      new Promise((done) => {
        if (this.over || !pipe.write(userLine(text))) return done('missed');
        this.pending.push({ text: text.trim(), done, taken });
      });
  };

  handle(ev: any): void {
    if (this.over || !ev || typeof ev !== 'object' || ev.parent_tool_use_id) return;
    if (ev.type === 'user' && ev.isReplay === true) {
      const text = replayText(ev.message?.content);
      const i = this.pending.findIndex((p) => p.text === text);
      if (i >= 0) {
        const p = this.pending.splice(i, 1)[0];
        // Now, not when the promise settles: the events after the echo in this same read belong below the message.
        p.taken?.();
        p.done('adopted');
      }
    } else if (ev.type === 'result') {
      this.over = true;
      this.pipe?.end();
      if (this.pending.length) this.pipe?.kill();
    }
  }

  /** The process is gone: what it didn't take in missed this turn. */
  close(): void {
    this.over = true;
    this.box.write = undefined;
    for (const p of this.pending.splice(0)) p.done('missed');
  }
}

/** A user message for `--input-format stream-json`. */
function userLine(text: string): string {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null, session_id: '' })}\n`;
}

function replayText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
    .trim();
}

class StreamState {
  sessionId?: string;
  result?: any;
  usage?: Usage;
  text = '';
  private streamedMessages = new Set<string>();
  private currentMessage?: string;
  private emittedText = false;
  private pendingNewBlock = false;
  /** The latest model request of the main thread: its model, the tokens it sent in and the ones it wrote. */
  private request?: { model?: string; input: number; output: number };
  private requestModel?: string;
  private contextWindow?: number;

  constructor(
    private readonly cwd: string,
    private readonly emit: (e: AgentEvent) => void,
  ) {}

  handle(ev: any): void {
    if (!ev || typeof ev !== 'object') return;
    // Events from sub-agents (Task tool) carry a parent id; keep the top-level story only.
    if (ev.parent_tool_use_id) return;

    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init') {
          if (ev.session_id) this.setSession(ev.session_id);
          if (ev.model) this.emit({ kind: 'model', model: ev.model });
        }
        break;

      case 'stream_event':
        this.handleStreamEvent(ev.event);
        break;

      case 'assistant': {
        const msg = ev.message ?? {};
        const streamed = msg.id && this.streamedMessages.has(msg.id);
        if (msg.usage) this.request = { model: msg.model, input: inputTokens(msg.usage), output: msg.usage.output_tokens ?? 0 };
        for (const block of msg.content ?? []) {
          if (block.type === 'text' && !streamed && block.text) {
            this.pushText(block.text, true);
          } else if (block.type === 'tool_use') {
            this.emit({ kind: 'tool', id: block.id, name: block.name, detail: describeTool(block.name, block.input, this.cwd) });
          }
        }
        break;
      }

      case 'user': {
        const content = ev.message?.content;
        if (!Array.isArray(content)) break;
        for (const block of content) {
          if (block.type === 'tool_result') this.emit({ kind: 'tool_done', id: block.tool_use_id, ok: !block.is_error });
        }
        break;
      }

      case 'rate_limit_event': {
        const limits = parseClaudeLimits(ev.rate_limit_info);
        if (limits) this.emit({ kind: 'limits', limits });
        break;
      }

      case 'result':
        this.result = ev;
        if (ev.session_id) this.setSession(ev.session_id);
        this.contextWindow = contextWindow(ev.modelUsage, this.request?.model);
        if (ev.usage) {
          this.usage = {
            input: (ev.usage.input_tokens ?? 0) + (ev.usage.cache_creation_input_tokens ?? 0) + (ev.usage.cache_read_input_tokens ?? 0),
            output: ev.usage.output_tokens ?? 0,
            cached: ev.usage.cache_read_input_tokens ?? 0,
          };
          this.emit({ kind: 'usage', usage: this.usage });
        }
        break;
    }
  }

  private handleStreamEvent(se: any): void {
    if (!se) return;
    if (se.type === 'message_start') {
      this.currentMessage = se.message?.id;
      this.requestModel = se.message?.model;
      // A new request has begun: its figure counts from now, even if the run is stopped before the reply ends.
      const u = se.message?.usage;
      if (u) this.request = { model: this.requestModel, input: inputTokens(u), output: u.output_tokens ?? 0 };
    } else if (se.type === 'message_delta' && se.usage) {
      // The reply's final count: the assistant event before it holds the output written so far only.
      const had = this.request;
      const input = se.usage.input_tokens === undefined ? had?.input : inputTokens(se.usage);
      if (input !== undefined) this.request = { model: this.requestModel ?? had?.model, input, output: se.usage.output_tokens ?? had?.output ?? 0 };
    } else if (se.type === 'content_block_start' && se.content_block?.type === 'text') {
      this.pendingNewBlock = true;
    } else if (se.type === 'content_block_delta' && se.delta?.type === 'text_delta' && se.delta.text) {
      if (this.currentMessage) this.streamedMessages.add(this.currentMessage);
      this.pushText(se.delta.text, this.pendingNewBlock);
      this.pendingNewBlock = false;
    }
  }

  private pushText(delta: string, newBlock: boolean): void {
    const sep = newBlock && this.emittedText ? '\n\n' : '';
    this.text += sep + delta;
    this.emit({ kind: 'text', delta, newBlock: newBlock && this.emittedText });
    this.emittedText = true;
  }

  /** Worked out from the latest request (P01S12 T2): the CLI gives no context figure of its own. */
  context(): ContextUsage | undefined {
    if (!this.request && !this.contextWindow) return undefined;
    return {
      ...(this.request && { used: this.request.input + this.request.output, estimated: true }),
      ...(this.contextWindow && { limit: this.contextWindow }),
    };
  }

  private setSession(id: string): void {
    if (this.sessionId === id) return;
    this.sessionId = id;
    this.emit({ kind: 'session', id });
  }
}

/** All a request sent in: fresh, written to the cache and read from it. */
function inputTokens(u: any): number {
  return (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
}

/** The result's `modelUsage` names each model the run used with its context window; one model alone needs no name. */
function contextWindow(usage: any, model?: string): number | undefined {
  const all = usage && typeof usage === 'object' ? Object.values(usage) : [];
  const hit: any = (model && usage?.[model]) ?? (all.length === 1 ? all[0] : undefined);
  return typeof hit?.contextWindow === 'number' && hit.contextWindow > 0 ? hit.contextWindow : undefined;
}

export function parseClaudeLimits(info: any): AgentLimits | undefined {
  if (!info) return undefined;
  const toWindow = (w: any) =>
    w && typeof w.utilization === 'number' ? { usedPercent: w.utilization * 100, resetsAt: w.resetsAt } : undefined;
  const windows = info.unifiedWindows;
  if (windows) {
    return { fiveHour: toWindow(windows.five_hour), weekly: toWindow(windows.seven_day), updatedAt: Date.now() };
  }
  if (typeof info.utilization === 'number') {
    const w = toWindow(info);
    if (info.rateLimitType === 'five_hour') return { fiveHour: w, updatedAt: Date.now() };
    if (info.rateLimitType?.startsWith('seven_day')) return { weekly: w, updatedAt: Date.now() };
  }
  return undefined;
}

/** The text of `/usage`: "Current session: 41% used · resets Oct 18, 10:50pm (UTC)". */
export function parseClaudeUsage(text: string, now = new Date()): AgentLimits | undefined {
  const window = (label: string): LimitWindow | undefined => {
    const m = new RegExp(`${label}:\\s*(\\d+(?:\\.\\d+)?)%\\s*used(?:\\s*·\\s*resets\\s+([^(\\n]+))?`, 'i').exec(text);
    return m ? { usedPercent: Number(m[1]), resetsAt: m[2] ? parseResetTime(m[2].trim(), now) : undefined } : undefined;
  };
  const out: AgentLimits = { fiveHour: window('Current session'), weekly: window('Current week \\(all models\\)'), updatedAt: now.getTime() };
  return out.fiveHour || out.weekly ? out : undefined;
}

/** "Oct 18, 10:50pm" or "1pm" → unix seconds. */
function parseResetTime(s: string, now: Date): number | undefined {
  const m = /^(?:([a-z]{3})[a-z]*\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i.exec(s);
  return m ? localTime(now, m[1], m[2], m[3], m[4], m[5]) : undefined;
}

export function describeTool(name: string, input: any, cwd: string): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const rel = (p: unknown) => (typeof p === 'string' ? shortPath(p, cwd) : undefined);
  switch (name) {
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return rel(input.file_path ?? input.notebook_path);
    case 'Bash':
      return truncate(String(input.command ?? ''), 140);
    case 'Grep':
      return truncate(input.path ? t().cli.inPath(input.pattern ?? '', rel(input.path)!) : String(input.pattern ?? ''), 140);
    case 'Glob':
      return truncate(String(input.pattern ?? ''), 140);
    case 'WebSearch':
      return truncate(String(input.query ?? ''), 140);
    case 'WebFetch':
      return truncate(String(input.url ?? ''), 140);
    case 'Task':
    case 'Agent':
      return truncate(String(input.description ?? input.prompt ?? ''), 140);
    case 'TodoWrite':
      return Array.isArray(input.todos) ? t().cli.items(input.todos.length) : undefined;
    default:
      return truncate(JSON.stringify(input), 140);
  }
}

export function shortPath(p: string, cwd: string): string {
  if (!isAbsolute(p)) return p;
  const r = relative(cwd, p);
  if (!r.startsWith('..')) return r || '.';
  const home = homedir();
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

function lastLines(s: string): string {
  return s.trim().split('\n').slice(-3).join('\n');
}
