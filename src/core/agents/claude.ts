import { homedir } from 'node:os';
import { relative, isAbsolute } from 'node:path';
import { t } from '../../i18n';
import { prompts } from '../prompts';
import type { AgentAdapter, AgentEvent, AgentLimits, AgentStatus, BackgroundTask, CompactOutcome, ContextUsage, LimitWindow, NativeCommand, RunInbox, RunOutcome, RunRequest, Usage } from '../types';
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

    // A command goes as typed: the read-only hint would end up in its arguments. The permission flags still apply.
    const prompt = req.native
      ? `/${req.native.name}${req.native.args ? ' ' + req.native.args : ''}`
      : req.autonomy === 'readonly' && !req.noTools
        ? req.prompt + readonlyHint(chrome)
        : req.prompt;
    const state = new StreamState(req.cwd, onEvent);
    const inbox = req.inbox && new Inbox(req.inbox);
    if (inbox) args.push('--input-format', 'stream-json', '--replay-user-messages');
    const res = await runJsonl(
      path,
      args,
      { cwd: req.cwd, stdin: inbox ? userLine(prompt) : prompt, onStdin: inbox?.open, signal, log: this.log },
      (line) => {
        // The process was ended for a message it would have taken in after its turn: what it still prints doesn't
        // change the result. Otherwise the run goes on until the process exits: background tasks keep it going after
        // the turn's result and wake it with how they ended, a turn of its own in this same run (P01S14).
        if (inbox?.cut) return;
        const ev = tryParseJson(line);
        inbox?.handle(ev, state.backgroundRunning);
        state.handle(ev);
      },
    );
    inbox?.close();

    if (res.aborted) return { ok: false, text: state.text, sessionId: state.sessionId, error: t().cli.stopped, context: state.context() };
    const r = state.result;
    // A turn woken after the result (a background task ended) that never got its own result: the CLI broke off.
    if (r && !r.is_error && r.subtype === 'success' && !state.unfinished) {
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
      (!state.unfinished && r && (typeof r.result === 'string' && r.is_error ? r.result : r.subtype)) ||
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

  /** The commands and skills the CLI reports when a session initializes in this folder; answered without a model call. */
  async listCommands(cwd: string): Promise<NativeCommand[]> {
    const path = await resolveBinary(this.binary());
    if (!path) throw new Error(t().cli.notFound('claude'));
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 30_000);
    let commands: NativeCommand[] | undefined;
    try {
      const stdin = JSON.stringify({ type: 'control_request', request_id: 'commands', request: { subtype: 'initialize' } }) + '\n';
      const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'];
      await runJsonl(path, args, { cwd, stdin, signal: ac.signal, log: this.log }, (line) => {
        commands = parseClaudeCommands(tryParseJson(line)) ?? commands;
        if (commands) ac.abort();
      });
    } finally {
      clearTimeout(timer);
    }
    if (!commands) throw new Error(t().cli.noCommands('claude'));
    return commands;
  }

  /** `/compact` on the session; done when the CLI reports the result of the compaction. */
  async compact(req: { sessionId: string; cwd: string; model?: string; instructions?: string }, signal: AbortSignal): Promise<CompactOutcome> {
    const path = (await resolveBinary(this.binary())) ?? this.binary();
    // No tools run while compacting; "dontAsk" keeps it that way whatever the user's defaults say.
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--resume', req.sessionId, '--permission-mode', 'dontAsk'];
    if (req.model) args.push('--model', req.model);
    const seen: { result?: string; before?: number; after?: number; final?: any } = {};
    // The CLI lists "/compact <optional custom summarization instructions>": they go along as typed.
    const stdin = `/compact${req.instructions ? ' ' + req.instructions : ''}`;
    const res = await runJsonl(path, args, { cwd: req.cwd, stdin, signal, log: this.log }, (line) => readCompaction(tryParseJson(line), seen));
    if (res.aborted) return { ok: false, error: t().cli.stopped };
    const failed = seen.final?.is_error || (seen.result && seen.result !== 'success');
    if (!failed && (seen.result === 'success' || seen.after !== undefined)) return { ok: true, before: seen.before, after: seen.after };
    const error =
      (typeof seen.final?.result === 'string' && seen.final.result) || (seen.result && seen.result !== 'success' ? seen.result : '') || lastLines(res.stderr) || t().cli.notCompacted('claude');
    return { ok: false, error };
  }
}

/** Built-in commands the panel runs: they answer locally and leave the session as it is. */
const CLAUDE_QUERIES = new Set(['context', 'usage']);
/** Built-in commands that start the chat over; not offered here. */
const CLAUDE_RESETS = new Set(['clear']);

/** The commands in the CLI's answer to `initialize`; undefined for any other line. */
export function parseClaudeCommands(msg: any): NativeCommand[] | undefined {
  const list = msg?.type === 'control_response' ? msg.response?.response?.commands : undefined;
  if (!Array.isArray(list)) return undefined;
  const out: NativeCommand[] = [];
  for (const c of list) {
    if (typeof c?.name !== 'string' || !c.name) continue;
    const kind = !c.builtin
      ? 'prompt'
      : c.name === 'compact'
        ? 'compact'
        : CLAUDE_QUERIES.has(c.name)
          ? 'query'
          : CLAUDE_RESETS.has(c.name)
            ? 'reset'
            : 'builtin';
    out.push({ name: c.name, description: String(c.description ?? ''), argumentHint: c.argumentHint || undefined, kind });
    // Aliases ("/cost" for "/usage") run the same command.
    for (const alias of Array.isArray(c.aliases) ? c.aliases : []) {
      if (typeof alias === 'string' && alias) out.push({ name: alias, description: String(c.description ?? ''), argumentHint: c.argumentHint || undefined, kind });
    }
  }
  return out;
}

/** Collects what a `/compact` run says: the outcome, the context sizes around it, and the final result line. */
export function readCompaction(msg: any, seen: { result?: string; before?: number; after?: number; final?: any }): void {
  if (msg?.type === 'system' && typeof msg.compact_result === 'string') seen.result = msg.compact_result;
  if (msg?.type === 'system' && msg.subtype === 'compact_boundary') {
    const meta = msg.compact_metadata ?? {};
    if (typeof meta.pre_tokens === 'number') seen.before = meta.pre_tokens;
    if (typeof meta.post_tokens === 'number') seen.after = meta.post_tokens;
  }
  if (msg?.type === 'result') seen.final = msg;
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
 *
 * Background tasks keep the process going after its turn (P01S14). Ending it then would end them too, so it is left
 * to take in what waits in its input as its next turn: echoed, a message counts as taken in by this run; if the
 * process exits first, as missed. Either way once.
 */
class Inbox {
  private pipe?: StdinPipe;
  private pending: { text: string; done: (how: 'adopted' | 'late' | 'missed') => void; taken?: (late: boolean) => void }[] = [];
  /** The turn this run was started for is over: nothing more is written. */
  over = false;
  /** The process was ended for a message it would have taken in after its turn. */
  cut = false;

  constructor(private readonly box: RunInbox) {}

  readonly open = (pipe: StdinPipe): void => {
    this.pipe = pipe;
    this.box.write = (text, taken) =>
      new Promise((done) => {
        if (this.over || !pipe.write(userLine(text))) return done('missed');
        this.pending.push({ text: text.trim(), done, taken });
      });
  };

  /** `background`: the CLI has background tasks running, which keep its process going after the turn. */
  handle(ev: any, background = false): void {
    if (this.cut || !ev || typeof ev !== 'object' || ev.parent_tool_use_id) return;
    if (ev.type === 'user' && ev.isReplay === true) {
      const text = replayText(ev.message?.content);
      const i = this.pending.findIndex((p) => p.text === text);
      if (i >= 0) {
        const p = this.pending.splice(i, 1)[0];
        // Echoed after the turn's result: past the turn's deadline, the CLI read it in a later turn (P01S14).
        const late = this.over;
        // Now, not when the promise settles: the events after the echo in this same read belong below the message.
        p.taken?.(late);
        p.done(late ? 'late' : 'adopted');
      }
    } else if (ev.type === 'result' && !this.over) {
      this.over = true;
      this.pipe?.end();
      if (this.pending.length && !background) {
        this.cut = true;
        this.pipe?.kill();
      }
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
  /** The last turn's result: background tasks may wake further turns after the first. */
  result?: any;
  /** All the turns' tokens: each result counts its own turn only. */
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
  /** A result came and no new turn has begun since (P01S14). */
  private afterResult = false;
  /** Descriptions of the tool calls, for the background tasks they start. */
  private toolDescriptions = new Map<string, string>();
  /** Background tasks seen, and those still running. Other tasks (a foreground sub-agent) aren't followed. */
  private backgroundSeen = new Set<string>();
  private backgroundLive = new Set<string>();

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
          // A turn woken after the result (a background task ended) starts over with init.
          this.turnStarts();
          if (ev.session_id) this.setSession(ev.session_id);
          if (ev.model) this.emit({ kind: 'model', model: ev.model });
        } else {
          this.handleTask(ev);
        }
        break;

      case 'stream_event':
        if (ev.event?.type === 'message_start') this.turnStarts();
        this.handleStreamEvent(ev.event);
        break;

      case 'assistant': {
        this.turnStarts();
        const msg = ev.message ?? {};
        const streamed = msg.id && this.streamedMessages.has(msg.id);
        if (msg.usage) this.request = { model: msg.model, input: inputTokens(msg.usage), output: msg.usage.output_tokens ?? 0 };
        for (const block of msg.content ?? []) {
          if (block.type === 'text' && !streamed && block.text) {
            this.pushText(block.text, true);
          } else if (block.type === 'tool_use') {
            if (typeof block.input?.description === 'string') this.toolDescriptions.set(block.id, block.input.description);
            this.emit({ kind: 'tool', id: block.id, name: block.name, detail: describeTool(block.name, block.input, this.cwd) });
          }
        }
        break;
      }

      case 'user': {
        const content = ev.message?.content;
        if (!Array.isArray(content)) break;
        for (const block of content) {
          if (block.type !== 'tool_result') continue;
          this.emit({ kind: 'tool_done', id: block.tool_use_id, ok: !block.is_error });
          // A command sent to the background answers at once with the task's id: the task itself runs on.
          const task = ev.tool_use_result?.backgroundTaskId;
          if (typeof task === 'string' && task) {
            this.taskSeen(task, { toolId: block.tool_use_id, description: this.toolDescriptions.get(block.tool_use_id) });
          }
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
          const had = this.usage;
          this.usage = {
            input: (had?.input ?? 0) + (ev.usage.input_tokens ?? 0) + (ev.usage.cache_creation_input_tokens ?? 0) + (ev.usage.cache_read_input_tokens ?? 0),
            output: (had?.output ?? 0) + (ev.usage.output_tokens ?? 0),
            cached: (had?.cached ?? 0) + (ev.usage.cache_read_input_tokens ?? 0),
          };
          this.emit({ kind: 'usage', usage: this.usage });
        }
        this.afterResult = true;
        this.emit({ kind: 'turn', ended: true });
        break;
    }
  }

  /** A turn began after the last result and hasn't ended with one of its own (P01S14). */
  get unfinished(): boolean {
    return !!this.result && !this.afterResult;
  }

  /** Background tasks still running, as far as the CLI has said: they keep its process going after the turn. */
  get backgroundRunning(): boolean {
    return this.backgroundLive.size > 0;
  }

  private turnStarts(): void {
    if (!this.afterResult) return;
    this.afterResult = false;
    this.emit({ kind: 'turn', ended: false });
  }

  /** The CLI's task events (P01S14): started, updated, ended (notification), and the list still running. */
  private handleTask(ev: any): void {
    const id = typeof ev.task_id === 'string' ? ev.task_id : undefined;
    switch (ev.subtype) {
      case 'task_started':
        if (id && ev.is_backgrounded === true) {
          this.taskSeen(id, { description: ev.description, toolId: ev.tool_use_id, startedAt: epoch(ev.start_time) });
        }
        break;
      case 'task_updated':
        if (id) this.taskEnds(id, ev.patch?.status);
        break;
      case 'task_notification':
        if (id) this.taskEnds(id, ev.status);
        break;
      case 'background_tasks_changed':
        for (const task of Array.isArray(ev.tasks) ? ev.tasks : []) {
          if (typeof task?.task_id === 'string' && !this.backgroundSeen.has(task.task_id)) {
            this.taskSeen(task.task_id, { description: task.description });
          }
        }
        break;
    }
  }

  private taskSeen(id: string, info: { description?: unknown; toolId?: unknown; startedAt?: number }): void {
    const first = !this.backgroundSeen.has(id);
    this.backgroundSeen.add(id);
    if (first) this.backgroundLive.add(id);
    this.emit({
      kind: 'background',
      id,
      ...(typeof info.description === 'string' && info.description && { description: info.description }),
      ...(typeof info.toolId === 'string' && { toolId: info.toolId }),
      ...(info.startedAt && { startedAt: info.startedAt }),
      ...(first && { status: 'running' as const }),
    });
  }

  private taskEnds(id: string, raw: unknown): void {
    const status = typeof raw === 'string' && Object.hasOwn(TASK_STATUS, raw) ? TASK_STATUS[raw] : undefined;
    // Only the tasks this run sent to the background; a foreground sub-agent's task isn't one.
    if (!status || !this.backgroundSeen.has(id)) return;
    if (status !== 'running') this.backgroundLive.delete(id);
    this.emit({ kind: 'background', id, status });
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

/** The CLI's task states, as Harness shows them: a task the CLI killed was stopped. */
const TASK_STATUS: Record<string, BackgroundTask['status']> = {
  pending: 'running',
  running: 'running',
  completed: 'completed',
  failed: 'failed',
  killed: 'stopped',
  stopped: 'stopped',
};

/** A time the CLI gave, in milliseconds since the epoch (seconds are scaled up). */
function epoch(v: unknown): number | undefined {
  if (typeof v !== 'number' || !(v > 0)) return undefined;
  return v < 1e12 ? v * 1000 : v;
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
    case 'PowerShell':
      // The one line the model gives about a command reads better than the command itself (P01S14).
      return truncate(typeof input.description === 'string' && input.description.trim() ? input.description.trim() : String(input.command ?? ''), 140);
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
