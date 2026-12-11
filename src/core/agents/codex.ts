import { open, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { t } from '../../i18n';
import type { AgentAdapter, AgentEvent, AgentLimits, AgentStatus, LimitWindow, RunOutcome, RunRequest } from '../types';
import { type Logger, nullLogger, resolveBinary, runJsonl, runText, tryParseJson } from '../proc';
import { CodexServer, runCodexTurn } from './codexServer';

/** Drives the official `codex` binary: turns on `codex app-server`, which a run can reach while Codex works. */
export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex' as const;
  private readonly server: CodexServer;

  constructor(
    private readonly binary: () => string,
    log: Logger = nullLogger,
  ) {
    this.server = new CodexServer(async () => (await resolveBinary(this.binary())) ?? this.binary(), log);
  }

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
    const autonomy = req.ephemeral ? 'readonly' : req.autonomy;
    // Codex has no "append system prompt" flag: new threads get the brief inline.
    const prompt = !req.sessionId && req.systemPrompt ? `${req.systemPrompt}\n\n---\n\n${req.prompt}` : req.prompt;
    const out = await runCodexTurn(this.server, req, autonomy, prompt, onEvent, signal);
    if (out.sessionId && !req.ephemeral) {
      const limits = await readCodexLimits(out.sessionId).catch(() => undefined);
      if (limits) onEvent({ kind: 'limits', limits });
    }
    return out;
  }

  /** Ends the app server and the turns it still runs. */
  dispose(): void {
    this.server.dispose();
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
}

export function parseCodexModels(cache: any): string[] {
  const models: any[] = Array.isArray(cache?.models) ? cache.models : [];
  return models
    .filter((m) => typeof m?.slug === 'string' && m.visibility !== 'hide')
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    .map((m) => m.slug);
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

async function findRollout(threadId: string): Promise<string | undefined> {
  const root = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
  // Rollouts live in sessions/YYYY/MM/DD; a resumed thread may be from an older day.
  for (let back = 0; back < 14; back++) {
    const d = new Date(Date.now() - back * 86_400_000);
    const dir = join(root, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
    const names = await readdir(dir).catch(() => [] as string[]);
    const hit = names.find((n) => n.endsWith(`${threadId}.jsonl`));
    if (hit) return join(dir, hit);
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
