import { open, readdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { t } from '../../i18n';
import type { AgentAdapter, AgentEvent, AgentLimits, AgentStatus, CompactOutcome, ContextUsage, LimitWindow, NativeCommand, RunOutcome, RunRequest, Usage } from '../types';
import { type Logger, nullLogger, resolveBinary, runJsonl, runText, truncate, tryParseJson } from '../proc';
import { shortPath } from './claude';

/** Drives the official `codex` binary via `codex exec --json`. */
export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex' as const;

  constructor(
    private readonly binary: () => string,
    private readonly log: Logger = nullLogger,
  ) {}

  async detect(): Promise<AgentStatus> {
    const path = await resolveBinary(this.binary());
    if (!path) return { id: this.id, installed: false, error: t().cli.notFound(this.binary()) };
    try {
      const version = (await runText(path, ['--version'])).replace(/^codex-cli\s*/, '');
      return { id: this.id, installed: true, version, path };
    } catch (e) {
      return { id: this.id, installed: false, path, error: String(e) };
    }
  }

  async run(req: RunRequest, onEvent: (e: AgentEvent) => void, signal: AbortSignal): Promise<RunOutcome> {
    const path = (await resolveBinary(this.binary())) ?? this.binary();
    const args = ['exec'];
    if (req.sessionId) args.push('resume', req.sessionId);
    args.push('--json', '--skip-git-repo-check');
    if (req.model) args.push('-m', req.model);
    if (req.effort) args.push('-c', `model_reasoning_effort="${req.effort}"`);
    if (req.ephemeral) args.push('--ephemeral');

    const autonomy = req.noTools ? 'readonly' : req.autonomy;
    if (autonomy === 'readonly') {
      // No escalation requests: with `approvals_reviewer = "auto_review"` in the user's config they get auto-approved
      // and the command runs outside the sandbox.
      args.push('-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"');
    } else if (autonomy === 'auto') {
      args.push('-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.network_access=true');
    } else {
      args.push('-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"');
    }

    let schemaFile: string | undefined;
    if (req.jsonSchema && !req.sessionId) {
      schemaFile = join(tmpdir(), `harness-schema-${process.pid}-${Date.now()}.json`);
      await writeFile(schemaFile, JSON.stringify(req.jsonSchema));
      args.push('--output-schema', schemaFile);
    }
    args.push('-');

    // Codex has no "append system prompt" flag: new threads get the brief inline. A skill is called by its `$name`,
    // which Codex picks up anywhere in the prompt; `exec` would take a "/command" as plain text.
    const task = req.native ? `$${req.native.name}${req.native.args ? ' ' + req.native.args : ''}` : req.prompt;
    const prompt = !req.sessionId && req.systemPrompt ? `${req.systemPrompt}\n\n---\n\n${task}` : task;

    const state = new CodexStream(req.cwd, onEvent);
    try {
      const res = await runJsonl(path, args, { cwd: req.cwd, stdin: prompt, signal, log: this.log }, (line) =>
        state.handle(tryParseJson(line)),
      );
      const sessionId = state.threadId ?? req.sessionId;

      let context: ContextUsage | undefined;
      if (sessionId && !req.ephemeral) {
        const limits = await readCodexLimits(sessionId).catch(() => undefined);
        if (limits) onEvent({ kind: 'limits', limits });
        context = await readCodexContext(sessionId).catch(() => undefined);
      }

      if (res.aborted) return { ok: false, text: state.text, sessionId, error: t().cli.stopped, context };
      if (state.failure || (!state.completed && (res.code !== 0 || state.lastReconnect))) {
        const diagnostic = res.stderr.trim().split('\n').slice(-3).join('\n');
        const error = state.failure ?? (diagnostic || state.lastReconnect || t().cli.exited('codex', res.code));
        return { ok: false, text: state.text, sessionId, error, usage: state.usage, context };
      }
      let structured: unknown;
      if (req.jsonSchema) structured = tryParseJson(state.lastMessage.trim());
      return { ok: true, text: state.text, sessionId, structured, usage: state.usage, context };
    } finally {
      if (schemaFile) await rm(schemaFile, { force: true });
    }
  }

  /** Live quota from the app server; the newest session log if that fails. */
  async readLimits(): Promise<AgentLimits | undefined> {
    const path = await resolveBinary(this.binary());
    const live = path ? await readAppServerLimits(path).catch(() => undefined) : undefined;
    return live ?? readLatestCodexLimits();
  }

  /** The model picker's list, which the CLI caches for the account. */
  async listModels(): Promise<string[]> {
    const file = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'models_cache.json');
    return parseCodexModels(tryParseJson(await readFile(file, 'utf8').catch(() => '')));
  }

  /** Compacting, which the app server offers per thread, and the skills it finds for this folder (no model call). */
  async listCommands(cwd: string): Promise<NativeCommand[]> {
    const path = await resolveBinary(this.binary());
    if (!path) throw new Error(t().cli.notFound(this.binary()));
    let reply: any;
    await appServer(path, cwd, [{ id: 2, method: 'skills/list', params: { cwds: [cwd] } }], 30_000, undefined, (m) => {
      if (m?.id !== 2) return false;
      reply = m;
      return true;
    });
    if (!reply) throw new Error(t().cli.noCommands('codex'));
    if (reply.error) throw new Error(String(reply.error.message ?? reply.error));
    return [{ name: 'compact', description: COMPACT_DESCRIPTION, kind: 'compact' }, ...parseCodexSkills(reply.result)];
  }

  /** `thread/compact/start` on the app server; done when the compaction item and its turn complete. */
  async compact(req: { sessionId: string; cwd: string }, signal: AbortSignal): Promise<CompactOutcome> {
    const path = (await resolveBinary(this.binary())) ?? this.binary();
    const requests = [
      { id: 2, method: 'thread/resume', params: { threadId: req.sessionId } },
      { id: 3, method: 'thread/compact/start', params: { threadId: req.sessionId } },
    ];
    const seen: { compacted?: boolean; error?: string } = {};
    let outcome: CompactOutcome | undefined;
    const finished = await appServer(path, req.cwd, requests, 10 * 60_000, signal, (m) => {
      outcome = readCodexCompaction(m, req.sessionId, seen);
      return !!outcome;
    });
    if (outcome) return outcome;
    if (signal.aborted) return { ok: false, error: t().cli.stopped };
    return { ok: false, error: seen.error ?? (finished ? t().cli.notCompacted('codex') : t().cli.timedOut('codex')) };
  }
}

const COMPACT_DESCRIPTION = 'Summarize the conversation so far to free up context';

/** Enabled skills from `skills/list`; Codex calls them by `$name`. */
export function parseCodexSkills(result: any): NativeCommand[] {
  const out: NativeCommand[] = [];
  const names = new Set<string>();
  for (const entry of Array.isArray(result?.data) ? result.data : []) {
    for (const s of Array.isArray(entry?.skills) ? entry.skills : []) {
      if (typeof s?.name !== 'string' || !s.name || s.enabled === false || names.has(s.name)) continue;
      names.add(s.name);
      out.push({ name: s.name, description: String(s.interface?.shortDescription ?? s.shortDescription ?? s.description ?? ''), kind: 'prompt' });
    }
  }
  return out;
}

/**
 * One app-server message during a compaction; returns the outcome once there is one. The server answers the request
 * at once and does the work in a turn: a `contextCompaction` item, then the turn's end with its status.
 */
export function readCodexCompaction(m: any, threadId: string, seen: { compacted?: boolean; error?: string }): CompactOutcome | undefined {
  if ((m?.id === 2 || m?.id === 3) && m.error) return { ok: false, error: String(m.error.message ?? m.error) };
  if (m?.method === 'error' && m.params?.error?.message) seen.error = String(m.params.error.message);
  const p = m?.params;
  if (p?.threadId !== threadId) return undefined;
  if (m.method === 'item/completed' && p.item?.type === 'contextCompaction') seen.compacted = true;
  if (m.method === 'turn/completed') {
    const status = p.turn?.status;
    if (status === 'completed' && seen.compacted) return { ok: true };
    return { ok: false, error: String(p.turn?.error?.message ?? seen.error ?? status ?? t().cli.notCompacted('codex')) };
  }
  return undefined;
}

/**
 * Sends requests to `codex app-server` in `cwd` until `done` says a message settles it, the time runs out or the
 * signal aborts. Resolves true when `done` ended it.
 */
async function appServer(path: string, cwd: string, requests: object[], ms: number, signal: AbortSignal | undefined, done: (m: any) => boolean): Promise<boolean> {
  const all = [{ id: 1, method: 'initialize', params: { clientInfo: { name: 'harness', version: '0.1.0' } } }, { method: 'initialized' }, ...requests];
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  const stop = () => ac.abort();
  signal?.addEventListener('abort', stop);
  let ended = false;
  try {
    // The server quits on EOF before answering, so stdin stays open until the reply arrives.
    const stdin = all.map((r) => JSON.stringify({ jsonrpc: '2.0', ...r })).join('\n') + '\n';
    await runJsonl(path, ['app-server'], { cwd, stdin, holdStdin: true, signal: ac.signal }, (line) => {
      if (ended || !done(tryParseJson(line))) return;
      ended = true;
      ac.abort();
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
  return ended;
}

export function parseCodexModels(cache: any): string[] {
  const models: any[] = Array.isArray(cache?.models) ? cache.models : [];
  return models
    .filter((m) => typeof m?.slug === 'string' && m.visibility !== 'hide')
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    .map((m) => m.slug);
}

class CodexStream {
  threadId?: string;
  usage?: Usage;
  failure?: string;
  lastReconnect?: string;
  completed = false;
  text = '';
  lastMessage = '';
  private messageText = new Map<string, string>();
  private startedTools = new Set<string>();

  constructor(
    private readonly cwd: string,
    private readonly emit: (e: AgentEvent) => void,
  ) {}

  handle(ev: any): void {
    if (!ev || typeof ev !== 'object') return;
    switch (ev.type) {
      case 'thread.started':
        this.threadId = ev.thread_id;
        this.emit({ kind: 'session', id: ev.thread_id });
        break;
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        this.handleItem(ev.item ?? {}, ev.type === 'item.completed');
        break;
      case 'turn.completed':
        this.completed = true;
        if (ev.usage) {
          this.usage = { input: ev.usage.input_tokens ?? 0, output: ev.usage.output_tokens ?? 0, cached: ev.usage.cached_input_tokens ?? 0 };
          this.emit({ kind: 'usage', usage: this.usage });
        }
        break;
      case 'turn.failed':
        this.failure = ev.error?.message ?? t().cli.turnFailed;
        break;
      case 'error': {
        const message = ev.message ?? t().cli.codexError;
        const retry = /^Reconnecting(?:\.{3}|…)\s*(\d+\/\d+)/i.exec(message);
        if (retry) {
          this.lastReconnect = message;
          const notice = /model is at capacity/i.test(message) ? t().cli.capacityRetry(retry[1]) : message;
          this.emit({ kind: 'reconnecting', message: notice });
        } else {
          this.failure = message;
        }
        break;
      }
    }
  }

  private handleItem(item: any, completed: boolean): void {
    const id = String(item.id ?? '');
    switch (item.type) {
      case 'agent_message': {
        const full = String(item.text ?? '');
        const prev = this.messageText.get(id);
        if (prev === undefined) {
          if (!full) return;
          const newBlock = this.text.length > 0;
          this.text += (newBlock ? '\n\n' : '') + full;
          this.emit({ kind: 'text', delta: full, newBlock });
        } else if (full.startsWith(prev) && full.length > prev.length) {
          const delta = full.slice(prev.length);
          this.text += delta;
          this.emit({ kind: 'text', delta });
        }
        this.messageText.set(id, full);
        if (completed) this.lastMessage = full;
        break;
      }
      case 'command_execution':
        this.tool(id, 'Shell', truncate(String(item.command ?? ''), 140));
        if (completed) this.emit({ kind: 'tool_done', id, ok: item.exit_code === 0 || item.status === 'completed' });
        break;
      case 'file_change': {
        const paths = (item.changes ?? []).map((c: any) => shortPath(String(c.path ?? ''), this.cwd));
        this.tool(id, 'Edit', truncate(paths.join(', '), 140));
        if (completed) this.emit({ kind: 'tool_done', id, ok: item.status !== 'failed' });
        break;
      }
      case 'mcp_tool_call':
        this.tool(id, `${item.server ?? 'mcp'}.${item.tool ?? ''}`);
        if (completed) this.emit({ kind: 'tool_done', id, ok: item.status !== 'failed' });
        break;
      case 'web_search':
        this.tool(id, 'WebSearch', truncate(String(item.query ?? ''), 140));
        if (completed) this.emit({ kind: 'tool_done', id, ok: true });
        break;
      case 'todo_list':
        this.tool(id, 'Plan', Array.isArray(item.items) ? t().cli.items(item.items.length) : undefined);
        if (completed) this.emit({ kind: 'tool_done', id, ok: true });
        break;
    }
  }

  private tool(id: string, name: string, detail?: string): void {
    if (this.startedTools.has(id)) return;
    this.startedTools.add(id);
    this.emit({ kind: 'tool', id, name, detail });
  }
}

/**
 * `codex exec --json` doesn't report quota, but the session rollout file logs
 * `rate_limits` with every token_count event. Read the newest one.
 */
export async function readCodexLimits(threadId: string): Promise<AgentLimits | undefined> {
  const file = await findRollout(threadId);
  return file ? limitsFromRollout(file) : undefined;
}

async function limitsFromRollout(file: string): Promise<AgentLimits | undefined> {
  const tail = await readTail(file, 256 * 1024);
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    const rl = tryParseJson(lines[i])?.payload?.rate_limits;
    if (rl) return parseCodexRateLimits(rl);
  }
  return undefined;
}

/**
 * The thread's context as Codex itself counts it: the newest token_count's latest request and the model's window,
 * logged in the same rollout file as the quota. Its `turn.completed` usage sums the whole turn, so it can't tell.
 */
export async function readCodexContext(threadId: string): Promise<ContextUsage | undefined> {
  const file = await findRollout(threadId);
  if (!file) return undefined;
  return fromEnd(file, (line) => {
    if (!line.includes('"token_count"')) return undefined;
    const info = tryParseJson(line)?.payload?.info;
    const used = info?.last_token_usage?.total_tokens;
    if (typeof used !== 'number') return undefined;
    const limit = info.model_context_window;
    return { used, ...(typeof limit === 'number' && limit > 0 && { limit }) };
  });
}

/**
 * The file's lines from the last one back, a chunk at a time, until `pick` finds what it wants: the newest count may
 * sit behind a long record (a turn's final message), past any fixed tail.
 */
async function fromEnd<T>(file: string, pick: (line: string) => T | undefined, chunk = 256 * 1024): Promise<T | undefined> {
  const fh = await open(file, 'r');
  try {
    let pos = (await fh.stat()).size;
    // The start of the earliest line read so far, which may go on in the chunk before.
    let carry = Buffer.alloc(0);
    while (pos > 0) {
      const len = Math.min(chunk, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, pos);
      const data = Buffer.concat([buf, carry]);
      let end = data.length;
      for (let i = data.length - 1; i >= 0; i--) {
        if (data[i] !== 0x0a) continue;
        const found = pick(data.subarray(i + 1, end).toString('utf8'));
        if (found !== undefined) return found;
        end = i;
      }
      carry = data.subarray(0, end);
    }
    return carry.length ? pick(carry.toString('utf8')) : undefined;
  } finally {
    await fh.close();
  }
}

/** Quota snapshot from the most recent Codex session on this machine (any client). */
export async function readLatestCodexLimits(): Promise<AgentLimits | undefined> {
  const root = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
  for (let back = 0; back < 7; back++) {
    const d = new Date(Date.now() - back * 86_400_000);
    const dir = join(root, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
    const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith('.jsonl')).sort().reverse();
    for (const name of names.slice(0, 5)) {
      const limits = await limitsFromRollout(join(dir, name)).catch(() => undefined);
      if (limits) return limits;
    }
  }
  return undefined;
}

/** A full snapshot: `codex app-server` answers in camelCase, rollout files use snake_case. */
export function parseCodexRateLimits(rl: any): AgentLimits | undefined {
  const out: AgentLimits = { fiveHour: null, weekly: null, updatedAt: Date.now() };
  for (const w of [rl?.primary, rl?.secondary]) {
    const used = w?.usedPercent ?? w?.used_percent;
    if (typeof used !== 'number') continue;
    const win: LimitWindow = { usedPercent: used, resetsAt: w.resetsAt ?? w.resets_at };
    if ((w.windowDurationMins ?? w.window_minutes) <= 6 * 60) out.fiveHour = win;
    else out.weekly = win;
  }
  return out.fiveHour || out.weekly ? out : undefined;
}

/** The account's live quota from `codex app-server` (JSON-RPC over stdio, no model call). */
async function readAppServerLimits(path: string): Promise<AgentLimits | undefined> {
  const requests = [
    { id: 1, method: 'initialize', params: { clientInfo: { name: 'harness', version: '0.1.0' } } },
    { method: 'initialized' },
    { id: 2, method: 'account/rateLimits/read' },
  ];
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 20_000);
  let limits: AgentLimits | undefined;
  try {
    // The server quits on EOF before answering, so stdin stays open until the reply arrives.
    const stdin = requests.map((r) => JSON.stringify({ jsonrpc: '2.0', ...r })).join('\n') + '\n';
    await runJsonl(path, ['app-server'], { cwd: homedir(), stdin, holdStdin: true, signal: ac.signal }, (line) => {
      const m = tryParseJson(line);
      if (m?.id !== 2) return;
      limits = parseCodexRateLimits(m.result?.rateLimits);
      ac.abort();
    });
  } finally {
    clearTimeout(timer);
  }
  return limits;
}

/** Rollouts found, by sessions folder and thread: a resumed thread keeps writing to the file it began in. */
const rollouts = new Map<string, string>();

async function findRollout(threadId: string): Promise<string | undefined> {
  const root = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
  const key = join(root, threadId);
  const known = rollouts.get(key);
  if (known && (await stat(known).catch(() => undefined))) return known;
  const found = await searchRollout(root, threadId);
  if (found) rollouts.set(key, found);
  return found;
}

async function searchRollout(root: string, threadId: string): Promise<string | undefined> {
  const inDir = async (dir: string) => {
    const hit = (await readdir(dir).catch(() => [] as string[])).find((n) => n.endsWith(`${threadId}.jsonl`));
    return hit && join(dir, hit);
  };
  // Rollouts live in sessions/YYYY/MM/DD; a resumed thread may be from an older day.
  for (let back = 0; back < 14; back++) {
    const d = new Date(Date.now() - back * 86_400_000);
    const hit = await inDir(join(root, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())));
    if (hit) return hit;
  }
  // A thread older than that (a chat picked up after weeks): every day folder, newest first.
  const sub = async (dir: string) => (await readdir(dir).catch(() => [] as string[])).filter((n) => /^\d+$/.test(n)).sort().reverse();
  for (const y of await sub(root)) {
    for (const m of await sub(join(root, y))) {
      for (const d of await sub(join(root, y, m))) {
        const hit = await inDir(join(root, y, m, d));
        if (hit) return hit;
      }
    }
  }
  return undefined;
}

async function readTail(file: string, bytes: number): Promise<string> {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally {
    await fh.close();
  }
}

const pad = (n: number) => String(n).padStart(2, '0');
