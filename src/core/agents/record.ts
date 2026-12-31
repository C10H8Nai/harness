import { lstat, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runJsonl, tryParseJson, type JsonlRun, type StdinPipe } from '../proc';
import type { AgentEvent, AgentLimits, RunOutcome, RunRequest } from '../types';

// Dedicated one-shot processes: no normal server, prompt logging, session, approval or member tools.
type ParseLimits = (info: any) => AgentLimits | undefined;
type Emit = (event: AgentEvent) => void;
const boundary = (emit: Emit) => emit({ kind: 'tool', name: 'read', id: '' });
const say = (emit: Emit, text: unknown, newBlock = true) => {
  if (typeof text === 'string' && text) emit({ kind: 'text', delta: text, newBlock });
};
const empty = (v: unknown) => Array.isArray(v) && v.length === 0;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export const unverified = (): RunOutcome => ({ ok: false, text: '', unverified: true });
function outcome(res: JsonlRun, ok: boolean, error?: string, text = ''): RunOutcome {
  // Errors are only for quota detection in the caller. Never put them on a card or in a log.
  return { ok: !res.aborted && ok, text, recordExit: res.code, stopped: res.aborted, error: ok ? undefined : error || res.stderr };
}

export async function helper(path: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv, stop?: AbortSignal) {
  const lines: string[] = [];
  const limit = AbortSignal.timeout(30_000);
  const signal = stop ? AbortSignal.any([stop, limit]) : limit;
  const res = await runJsonl(path, args, { cwd, env, signal }, line => lines.push(line));
  return !res.aborted && res.code === 0 ? lines.join('\n') : undefined;
}

function safeClaude(init: any): boolean {
  const read = ['Read', 'Grep', 'Glob'];
  return Array.isArray(init.tools) && read.every(tool => init.tools.includes(tool)) &&
    init.tools.every((t: string) => read.includes(t) || t === 'EndConversation') &&
    empty(init.mcp_servers) && empty(init.skills) && Array.isArray(init.plugins) &&
    init.plugins.every((p: any) => p?.path === 'builtin');
}

export async function claudeRecord(path: string, req: RunRequest, emit: Emit, signal: AbortSignal,
  userLine: (s: string) => string, parseLimits: ParseLimits, effort?: string): Promise<RunOutcome> {
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--restricted', '--safe-mode', '--no-chrome', '--disable-slash-commands', '--no-session-persistence',
    '--strict-mcp-config', '--permission-mode', 'dontAsk', '--settings', '{"disableAllHooks":true}',
    '--tools', 'Read,Grep,Glob', '--allowedTools', 'Read,Grep,Glob'];
  if (req.model) args.push('--model', req.model);
  if (effort) args.push('--effort', effort);
  let pipe: StdinPipe;
  let checked = false, sent = false, closed = false, refused = false;
  let result: any;
  // Closing the pipe prevents a late init from releasing the transcript. Only a policy mismatch disables the reader.
  const close = () => { closed = true; pipe?.kill(); };
  const timer = setTimeout(close, 30_000).unref();
  try {
    const res = await runJsonl(path, args, {
      cwd: req.cwd, signal, stdin: userLine('Reply with just the word ready.'), onStdin: p => { pipe = p; },
    }, line => {
      const ev = tryParseJson(line);
      if (closed || signal.aborted || !ev) return;
      if (ev.type === 'rate_limit_event') {
        const limits = parseLimits(ev.rate_limit_info);
        if (limits) emit({ kind: 'limits', limits });
      }
      if (ev.type === 'system' && ev.subtype === 'init') {
        if (!safeClaude(ev)) { refused = true; return close(); }
        checked = true;
        clearTimeout(timer);
      }
      if (!sent) {
        if (ev.type !== 'result') return;
        if (ev.is_error || ev.subtype !== 'success') { result = ev; return close(); }
        if (!checked) { refused = true; return close(); }
        sent = pipe.write(userLine(req.prompt));
        pipe.end();
      } else if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
        for (const block of ev.message.content) {
          if (block?.type === 'text') say(emit, block.text);
          if (block?.type === 'tool_use') boundary(emit);
        }
      } else if (ev.type === 'result') result = ev;
    });
    if (refused) return { ...unverified(), recordExit: res.code };
    const ok = sent && res.code === 0 && result?.subtype === 'success' && !result.is_error;
    const error = result?.result || (Array.isArray(result?.errors) && result.errors.join('\n'));
    return outcome(res, ok, error, ok ? result.result : '');
  } finally { clearTimeout(timer); }
}

const codexFlags = [
  ...['plugins', 'remote_plugin', 'apps', 'hooks', 'browser_use', 'computer_use', 'in_app_browser',
    'image_generation', 'skill_mcp_dependency_install', 'multi_agent_v2'].flatMap(feature => ['--disable', feature]),
  '-c', 'web_search="disabled"',
];

function disconnected(s: any): boolean {
  return object(s?.tools) && !Object.keys(s.tools).length && s.serverInfo == null &&
    empty(s.resources) && empty(s.resourceTemplates);
}

export async function codexRecord(path: string, req: RunRequest, emit: Emit, signal: AbortSignal, parseLimits: ParseLimits): Promise<RunOutcome> {
  const { cwd, model, effort } = req;
  const raw = await helper(path, [...codexFlags, 'mcp', 'list', '--json'], cwd, {}, signal);
  if (!raw?.trim()) return { ok: false, text: '', stopped: signal.aborted };
  const list = tryParseJson(raw);
  if (!Array.isArray(list) || list.some(s => typeof s?.name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(s.name))) return unverified();
  const args = [...codexFlags, ...list.flatMap(s => ['-c', 'mcp_servers.' + s.name + '.enabled=false']), 'app-server'];
  let pipe: StdinPipe;
  let threadId: string | undefined, error: string | undefined;
  let sent = false, done = false, closed = false, refused = false;
  let id = 0;
  const close = () => { closed = true; pipe?.kill(); };
  const refuse = () => { refused = true; close(); };
  const timer = setTimeout(close, 30_000).unref();
  const request = (method: string, params: object) => {
    if (!pipe.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')) close();
  };
  const onStdin = (p: StdinPipe) => {
    pipe = p;
    request('initialize', { clientInfo: { name: 'harness_record', version: '1.0.0' } });
  };
  try {
    const res = await runJsonl(path, args, { cwd, signal, onStdin }, line => {
      const ev = tryParseJson(line);
      if (!ev || signal.aborted || closed) return;
      if (ev.id != null) {
        // No inbound requests are expected, in particular no permissions or dynamic tools.
        if (ev.id !== id || ev.method) return refuse();
        if (ev.error) { error = ev.error.message; return close(); }
        if (!ev.result) return refuse();
        const r = ev.result;
        switch (id) {
          case 1:
            pipe.write('{"jsonrpc":"2.0","method":"initialized"}\n');
            return request('config/read', { cwd });
          case 2: {
            const servers = r.config?.mcp_servers;
            if (!object(servers) || !Object.values(servers).every(s => object(s) && s.enabled === false)) return refuse();
            return request('thread/start', { cwd, model, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' });
          }
          case 3:
            if (r.sandbox?.type !== 'readOnly' || r.sandbox.networkAccess !== false || r.approvalPolicy !== 'never' ||
                !r.thread?.id || r.thread.ephemeral !== true) return refuse();
            threadId = r.thread.id;
            return request('mcpServerStatus/list', {});
          case 4:
            if (!Array.isArray(r.data) || r.nextCursor != null || !r.data.every(disconnected)) return refuse();
            clearTimeout(timer);
            sent = true;
            return request('turn/start', { threadId, cwd, model, effort, approvalPolicy: 'never',
              sandboxPolicy: { type: 'readOnly', networkAccess: false },
              input: [{ type: 'text', text: req.prompt, text_elements: [] }] });
        }
      }
      if (ev.method === 'account/rateLimits/updated' && ev.params?.rateLimits) {
        const limits = parseLimits(ev.params.rateLimits);
        if (limits) emit({ kind: 'limits', limits });
      }
      if (!sent || ev.params?.threadId !== threadId) return;
      const item = ev.params.item;
      if (ev.method === 'item/started' && ['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch'].includes(item?.type))
        boundary(emit);
      if (ev.method === 'item/completed' && item?.type === 'agentMessage') say(emit, item.text);
      if (ev.method === 'turn/completed') {
        done = ev.params.turn?.status === 'completed';
        error = ev.params.turn?.error?.message;
        closed = true;
        pipe.end();
      }
    });
    return refused ? { ...unverified(), recordExit: res.code } : outcome(res, sent && done, error);
  } finally { clearTimeout(timer); }
}

const agyFlags = ['--no-server', '--input-format', 'stream-json', '--output-format', 'stream-json',
  '--disable-slash-commands', '--settings', JSON.stringify({ permissions: {
    deny: ['write_file(*)', 'command(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)'],
  } })];

async function cleanGemini(path: string, id: string, interrupted: boolean, start: number): Promise<boolean> {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) return false;
  const root = join(homedir(), '.gemini', 'antigravity-cli');
  const folder = join(root, 'brain', id);
  const db = join(root, 'conversations', id + '.db');
  const check = (p: string) => lstat(p).catch(e => { if (e.code !== 'ENOENT') throw e; });
  // Do not follow a redirected history or remove an existing conversation even if the CLI reused an ID.
  for (const p of [join(homedir(), '.gemini'), root, join(root, 'brain'), join(root, 'conversations'), folder, db]) {
    const stat = await check(p);
    if (stat?.isSymbolicLink() || (stat && (p === folder || p === db) && stat.birthtimeMs < start - 1000)) return false;
  }
  // After cancellation or a crash, clean silently skips busy turns. Reopen with EOF to clear that state.
  if (interrupted && await check(db)) await helper(path, ['--conversation', id, ...agyFlags], tmpdir());
  const cleaned = await helper(path, ['conversations', 'clean', '--yes', id], tmpdir());
  if (cleaned === undefined || await check(db)) return false;
  await rm(folder, { recursive: true, force: true });
  return true;
}

export async function geminiRecord(path: string, req: RunRequest, emit: Emit, signal: AbortSignal, effort?: string): Promise<RunOutcome> {
  const args = [...agyFlags];
  if (req.model) args.push('--model', req.model);
  if (effort) args.push('--effort', effort);
  const start = Date.now();
  let id: string | undefined, result: any;
  const stdin = JSON.stringify({ event: 'user', message: { content: req.prompt } }) + '\n';
  const res = await runJsonl(path, args, { cwd: req.cwd, signal, stdin }, line => {
    const ev = tryParseJson(line);
    if (ev?.event === 'init' && !id) id = ev.conversation_id ?? ev.init?.conversation_id;
    if (ev?.event === 'step_update') {
      const step = ev.step_update;
      if (step?.step_type === 'agent_response') say(emit, step.text_delta, false);
      else boundary(emit);
    }
    if (ev?.event === 'result') result = ev.result;
  });
  const cleaned = typeof id === 'string' && await cleanGemini(path, id, res.aborted || res.code !== 0, start).catch(() => false);
  return outcome(res, cleaned && res.code === 0 && result?.status === 'SUCCESS', result?.error?.message, result?.response);
}
