import { trackChild } from '../processTracking';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolve } from 'node:path';
import { t } from '../../i18n';
import { freeLocalPort, launcher } from '../proc';
import type { RunRequest, SteerResult } from '../types';
import { turnText } from '../prompts/assemble';
import { OpenCodeMembers, openCodeForm, type OpenCodeTimers } from './opencodeQuestions';

type Options = {
  /** The member's name, in what the panel says about its commands. */
  label: string;
  binary: string;
  config: (tools: string[]) => string;
  env: NodeJS.ProcessEnv;
  agent?: string;
  agents: string[];
  req: RunRequest;
  signal: AbortSignal;
  timers: OpenCodeTimers;
  prompt: string;
  ready(ok: boolean): void;
  handle(event: object): void;
};

/** Nothing reached the server. */
class Unavailable extends Error {}
/** The connection broke: what was sent may or may not have arrived. */
class Lost extends Error {}
const unavailable = () => new Unavailable(t().question.opencodeUnavailable);
const lost = () => new Lost(t().question.opencodeLost);
const safeId = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]+$/.test(s);

/** Do not attach to a desktop instance, inherit a server credential, or follow redirects. */
class PrivateServer {
  private base = '';
  private auth = '';
  private readonly ended = new AbortController();
  readonly signal: AbortSignal;
  private child?: ReturnType<typeof spawn>;

  constructor(signal: AbortSignal) {
    this.signal = AbortSignal.any([signal, this.ended.signal]);
  }

  async start(binary: string, cwd: string, config: NodeJS.ProcessEnv): Promise<void> {
    this.signal.throwIfAborted();
    const launch = launcher(binary);
    const env = { ...process.env, ...config };
    for (const key of Object.keys(env)) if (/^OPENCODE_SERVER_/i.test(key)) delete env[key];
    // With --port 0 OpenCode picks its own port, which may be one fetch refuses (6000, 6665…): pick a good one here.
    const port = await freeLocalPort();
    const child = this.child = spawn(launch.file, [...launch.args, 'serve', '--hostname', '127.0.0.1', '--port', String(port)], {
      cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const end = () => this.ended.abort(lost());
    trackChild(child);
    child.once('error', end);
    child.once('exit', end);
    const line = (s: string) => {
      const url = /^server listening on (http:\/\/127\.0\.0\.1:\d+)\s*$/i.exec(s);
      const password = /^server password\s+(\S+)\s*$/i.exec(s);
      if (url && !this.base) this.base = url[1];
      if (password && !this.auth) this.auth = 'Basic ' + Buffer.from('opencode:' + password[1]).toString('base64');
    };
    for (const pipe of [child.stdout, child.stderr]) createInterface({ input: pipe }).on('line', line);
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(15000)]);
    while (!this.base || !this.auth) await sleep(40, undefined, { signal });
    const denied = await fetch(this.base + '/api/agent', { redirect: 'error', signal });
    await denied.body?.cancel();
    if (denied.status !== 401) throw unavailable();
  }

  /** The response as it came, for a caller that tells some failures apart. */
  raw(path: string, body?: object, method = body ? 'POST' : 'GET'): Promise<Response> {
    return fetch(this.base + '/api/' + path, {
      method, redirect: 'error', signal: AbortSignal.any([this.signal, AbortSignal.timeout(10000)]),
      headers: { Authorization: this.auth, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
  }

  async api(path: string, body?: object, method = body ? 'POST' : 'GET'): Promise<any> {
    const response = await this.raw(path, body, method);
    if (!response.ok) {
      await response.body?.cancel();
      throw lost();
    }
    if (response.status !== 204) return response.json();
  }

  fail(): void {
    this.ended.abort(lost());
  }

  async close(): Promise<void> {
    this.fail();
    const child = this.child;
    if (!child?.pid) return;
    if (process.platform === 'win32') {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((done) => {
        const kill = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        kill.once('error', () => { child.kill(); done(); });
        kill.once('exit', () => done());
      });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
}

/** How long a command's user message may take to turn up. */
const CLAIM_MS = 15_000;
/** How long a compaction may take. */
const COMPACT_MS = 180_000;

type Api = (path: string, body?: object, method?: string) => Promise<any>;

/**
 * Nothing waits in the session's inbox and nothing runs in it (P01S16C02 D5): what turns up next is ours. The last
 * message's ID, if any. That message says nothing about it: a stopped turn leaves no idle, and a model change comes
 * after one (2.6.6, seen live).
 */
async function quiet(api: Api, id: string, label: string): Promise<string | undefined> {
  const { data: active } = await api('session/active');
  const { data: inbox } = await api('session/' + id + '/inbox');
  if (!active || !Array.isArray(inbox)) throw unavailable();
  if (Object.hasOwn(active, id) || inbox.length) throw Error(t().commands.pending(label));
  return (await api('session/' + id + '/message?order=desc&limit=1')).data[0]?.id;
}

/** The one user message after `before`, else `unclaimed`: never a guess, never sent again. */
async function claim(api: Api, path: string, before: string | undefined, unclaimed: () => Error, signal: AbortSignal): Promise<string> {
  const deadline = Date.now() + CLAIM_MS;
  for (;;) {
    const { data } = await api(path + 'message?order=desc&limit=32');
    const at = before ? data.findIndex((m: any) => m.id === before) : data.length;
    if (at < 0) throw unclaimed();
    const users = data.slice(0, at).filter((m: any) => m.type === 'user');
    if (users.length > 1 || (users.length === 1 && !safeId(users[0].id))) throw unclaimed();
    if (users.length === 1) return users[0].id;
    if (Date.now() > deadline) throw unclaimed();
    await sleep(200, undefined, { signal });
  }
}

/**
 * The CLI's commands for `cwd` (P01S16C02 D4), from a private server that runs nothing. Right after it starts the list
 * is still filling in (2.6.6, seen live): it counts once it has stayed the same for a second.
 */
export async function serverCommands(o: { binary: string; cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number }): Promise<{ name: string; description: string }[]> {
  const server = new PrivateServer(o.signal ?? new AbortController().signal);
  try {
    await server.start(o.binary, o.cwd, o.env);
    const deadline = Date.now() + (o.timeoutMs ?? 10_000);
    let last = '';
    let since = Date.now();
    for (;;) {
      const { data } = await server.api('command?location[directory]=' + encodeURIComponent(o.cwd));
      if (!Array.isArray(data)) throw unavailable();
      const list = data.filter((c: any) => typeof c?.name === 'string' && c.name)
        .map((c: any) => ({ name: String(c.name), description: typeof c.description === 'string' ? c.description : '' }));
      const key = JSON.stringify(list);
      if (key !== last) [last, since] = [key, Date.now()];
      else if (list.length && Date.now() - since >= 1000) return list;
      if (Date.now() > deadline) throw unavailable();
      await sleep(250, undefined, { signal: server.signal });
    }
  } catch (e) {
    // Said under "can't read the commands": nothing about question cards.
    throw e instanceof Unavailable || e instanceof Lost || e instanceof TypeError || server.signal.aborted ? Error(t().cli.timedOut('OpenCode')) : e;
  } finally {
    await server.close();
  }
}

/**
 * Compacts the session (P01S16C02 D5) with the agent and model this chat runs it with now. The compaction's own record
 * says how it went: the end of the work after it only says it is over.
 */
export async function compactSession(o: {
  label: string; binary: string; cwd: string; env: NodeJS.ProcessEnv; sessionId: string; agent?: string; agents: string[]; model?: string; signal: AbortSignal;
}): Promise<{ ok: boolean; error?: string }> {
  const server = new PrivateServer(o.signal);
  let sent = false;
  try {
    // Never a new session in its place.
    if (!safeId(o.sessionId)) throw unavailable();
    await server.start(o.binary, o.cwd, o.env);
    const api = server.api.bind(server);
    const { session } = await prepare(api, server.signal, { ...o, exclusive: true });
    const path = 'session/' + session.id + '/';
    sent = true;
    const { data: entry } = await api(path + 'compact', {});
    if (entry?.type !== 'compaction' || !safeId(entry.id)) throw lost();
    const deadline = Date.now() + COMPACT_MS;
    for (;;) {
      const { data } = await api(path + 'message?order=desc&limit=32');
      const at = data.findIndex((m: any) => m.id === entry.id);
      const own = data[at];
      // 2.6.6: running, completed or failed.
      if (own?.status === 'completed') return { ok: true };
      if (own?.status === 'failed') return { ok: false, error: t().commands.compactFailed(o.label, own.error?.message || own.error?.type || '?') };
      // Work that ended badly after it, with the compaction never finished: it won't be.
      const end = at > 0 ? data.slice(0, at).filter((m: any) => m.type === 'idle').at(-1) : undefined;
      if (end && end.outcome !== 'succeeded') return { ok: false, error: t().commands.compactFailed(o.label, end.error?.message || end.outcome) };
      if (Date.now() > deadline) return { ok: false, error: t().commands.compactFailed(o.label, t().cli.timedOut('OpenCode')) };
      await sleep(500, undefined, { signal: server.signal });
    }
  } catch (e) {
    if (o.signal.aborted) return { ok: false, error: t().cli.stopped };
    return { ok: false, error: commandError(server.signal.aborted ? lost() : e, o.label, sent).message };
  } finally {
    await server.close();
  }
}

/**
 * The chat's session on this server, checked and set to the agent and model of this run. A command or a compaction
 * (`exclusive`) first finds the session with nothing going on, before anything in it changes (P01S16C02 D5); `before`
 * is its last message then.
 */
async function prepare(api: Api, signal: AbortSignal, o: {
  label: string; cwd: string; sessionId?: string; title?: string; agent?: string; agents: string[]; model?: string;
  /** The member tools' MCP server, which must be connected first. */
  mcp?: string;
  exclusive?: boolean;
}): Promise<{ session: any; before?: string }> {
  const model = o.model?.match(/^([^/]+)\/([^#]+)(?:#(.+))?$/);
  if (o.model && !model) throw unavailable();
  const selected = model && { providerID: model[1], id: model[2], variant: model[3] };
  const matches = (actual: any) => !selected || (actual?.providerID === selected.providerID &&
    actual.id === selected.id && (!selected.variant || selected.variant === actual.variant));
  if (o.sessionId && !safeId(o.sessionId)) throw unavailable();
  const { data: session } = o.sessionId ? await api('session/' + o.sessionId) :
    // The automatic title request forces reasoning_effort=none, which some LM Studio templates reject.
    await api('session', { location: { directory: o.cwd }, agent: o.agent, model: selected ?? undefined,
      title: o.title?.trim() || 'Harness ' + new Date().toISOString() });
  if (!safeId(session.id) || (o.sessionId && session.id !== o.sessionId) ||
      !session.location?.directory || resolve(session.location.directory) !== resolve(o.cwd) || session.permissions?.length) throw unavailable();
  const root = 'session/' + session.id;
  const path = root + '/';
  // The server registers built-ins before loading the location's config and MCP servers.
  for (let i = 0; ; i++) {
    const { data } = await api('agent');
    const connected = !o.mcp || (await api('mcp')).data.some((x: any) => x.name === o.mcp && x.status?.status === 'connected');
    if (connected && o.agents.every((id) => data.some((x: any) => x.id === id))) break;
    if (i >= 50) throw unavailable();
    await sleep(100, undefined, { signal });
  }
  const before = o.exclusive ? await quiet(api, session.id, o.label) : undefined;
  if ((await api(path + 'form')).data.length) throw unavailable();
  if (o.agent && session.agent !== o.agent) await api(path + 'agent', { agent: o.agent });
  if (!matches(session.model)) await api(path + 'model', { model: selected });
  const checked = (await api(root)).data;
  if (checked.id !== session.id || (o.agent && checked.agent !== o.agent) || !matches(checked.model)) throw unavailable();
  return { session, before };
}

/** Why the server turned a command down, by its error's tag (2.6.6): no such command, no such session, or its words. */
async function refusal(response: Response, label: string, name: string): Promise<Error> {
  const body = await response.json().catch(() => undefined);
  if (body?._tag === 'CommandNotFoundError') return Error(t().commands.missing(label, name));
  if (body?._tag === 'SessionNotFoundError') return Error(t().commands.sessionGone(label));
  return typeof body?.message === 'string' && body.message ? Error(t().commands.refused(label, name, body.message)) : lost();
}

/**
 * A command's or a compaction's failure in its own words: the question-card wording is about something it doesn't do.
 * `sent`: whether it may have reached the server.
 */
function commandError(e: unknown, label: string, sent: boolean): Error {
  const broken = e instanceof Lost || e instanceof TypeError;
  if (e instanceof Unavailable || (broken && !sent)) return Error(t().commands.serverUnavailable(label));
  if (broken) return Error(t().commands.serverLost(label));
  return e instanceof Error ? e : Error(String(e));
}

/** Only return false before the first input is attempted. A missing receipt is never a reason to replay. */
export async function runInteractive(o: Options): Promise<boolean> {
  const { req, timers, handle } = o;
  const server = new PrivateServer(o.signal);
  // A command of the CLI's own asks neither the user nor a teammate (agent-capabilities spec, P01S16C02 D5).
  const mcp = req.memberTool && !req.native ? new OpenCodeMembers(req.memberTool, req.cwd, req.memberTools) : undefined;
  const asks = !req.textTurn && !req.native;
  const forms = new Map<string, (ok: boolean) => void>();
  const acknowledge = (id: string, ok: boolean) => {
    const finish = forms.get(id);
    forms.delete(id);
    finish?.(ok);
  };
  const seen = new Set<string>();
  const completed = new Set<string>();
  const streamed = new Set<string>();
  let attempted = false;
  let writable = false;
  try {
    const config = JSON.parse(o.config(asks ? ['question', ...(mcp?.names ?? [])] : []));
    if (!asks) {
      // Even full-access agents can have the question tool enabled in their own config.
      const deny = { action: 'question', resource: '*', effect: 'deny' };
      config.permissions.push(deny);
      for (const id of o.agents) config.agents[id].permissions.push(deny);
    }
    if (mcp) config.mcp = await mcp.listen();
    await server.start(o.binary, req.cwd, { ...o.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) });
    const api = server.api.bind(server);
    const { session, before } = await prepare(api, server.signal, {
      label: o.label, cwd: req.cwd, sessionId: req.sessionId, title: req.sessionTitle, agent: o.agent, agents: o.agents,
      model: req.model, mcp: mcp?.name, exclusive: !!req.native,
    });
    const path = 'session/' + session.id + '/';

    async function prompt(text: string): Promise<string> {
      const { data } = await api(path + 'prompt', { text, delivery: 'steer' });
      if (data?.sessionID !== session.id || data.type !== 'user' || !safeId(data.id)) throw lost();
      return data.id;
    }

    /**
     * The CLI's own command (P01S16C02 D5). The server answers 204 without the message it starts: the session had
     * nothing else going on (`prepare`), so the one user message that turns up after it is the command's.
     */
    async function command(native: { name: string; args: string }): Promise<string> {
      const response = await server.raw(path + 'command', { name: native.name, text: native.args });
      if (!response.ok) throw await refusal(response, o.label, native.name);
      await response.body?.cancel();
      return claim(api, path, before, () => Error(t().commands.unclaimed(o.label, native.name)), server.signal);
    }
    attempted = true;
    let cancelled = false;
    if (req.textTurn && !req.textTurn()) throw Error(t().question.localUnavailable);
    // How to use them is in the standing rules. Named here too, or a local model at times answers as if it had none.
    let first = req.native ? await command(req.native)
      : await prompt(req.textTurn ? o.prompt : turnText(req.turn ?? o.prompt, { tools: ['question', ...(mcp?.names ?? [])] }));
    handle({ sessionID: session.id });
    if (req.inbox && mcp) {
      writable = true;
      let queue = Promise.resolve();
      req.inbox.writeMember = (text) => {
        const send = queue.then(async (): Promise<SteerResult> => {
          if (!writable) return 'missed';
          try {
            await prompt(text);
            return 'adopted';
          } catch { return 'unconfirmed'; }
        });
        queue = send.then(() => {});
        return send;
      };
      o.ready(true);
    }

    // Stop at the current prompt or an already consumed message. Never replay old cards on resume.
    let progress = '';
    const waiting = new Set<string>();
    const replies = new Set<Promise<void>>();
    for (;;) {
      const batch: any[] = [];
      let query = '?order=desc&limit=32';
      for (;;) {
        const { data, cursor } = await api(path + 'message' + query);
        const boundary = data.findIndex((m: any) => m.id === first || completed.has(m.id));
        if (boundary >= 0) {
          batch.push(...data.slice(0, boundary));
          break;
        }
        if (!cursor?.next) break;
        batch.push(...data);
        query = '?cursor=' + encodeURIComponent(cursor.next);
      }
      const idle = batch[0]?.type === 'idle' ? batch[0] : undefined;
      const running = new Map<string, any>();
      for (const m of batch.reverse()) {
        if (m.type !== 'assistant') continue;
        for (const c of m.content ?? []) {
          if (c.type !== 'tool') continue;
          mcp?.observe(m.id, c);
          if (c.name === 'question' && c.state?.status === 'running') running.set(m.id, m);
        }
        // OpenCode marks the model stream finished before any long-running tools return.
        if ((m.time?.streamed || m.time?.completed) && !streamed.has(m.id)) {
          streamed.add(m.id);
          for (const c of m.content ?? []) if (c.type === 'text') handle({ type: 'text', part: c });
        }
        if (!m.time?.completed) continue;
        completed.add(m.id);
        for (const c of m.content ?? []) {
          if (c.type === 'tool' && c.name !== 'question' && !mcp?.names.includes(c.name)) {
            handle({ type: 'tool_use', part: { ...c, tool: c.name } });
          }
        }
        if (m.tokens) handle({ type: 'step_finish', part: { tokens: m.tokens } });
      }
      const stamp = JSON.stringify(batch.map((m) => [m.id, m.content, m.time]));
      if (stamp !== progress && batch.length) timers.event();
      progress = stamp;
      if (idle) {
        if (waiting.size) throw lost();
        // An idle snapshot can overtake the HTTP receipt for the last answer.
        await Promise.all(replies);
        server.signal.throwIfAborted();
        // DELETE ends OpenCode's turn. Continue only after an acknowledged dismissal,
        // in this session and with the original remaining time, never by replaying the task.
        if (cancelled && idle.outcome === 'interrupted') {
          cancelled = false;
          first = await prompt('[Harness] The user cancelled the question. Continue without an answer or finish if blocked. Do not ask it again.');
          continue;
        }
        writable = false;
        if (idle.outcome !== 'succeeded') throw idle.error?.message ? Error(idle.error.message) : lost();
        return true;
      }

      if (running.size || waiting.size) {
        const active = (await api(path + 'form')).data;
        for (const id of waiting) {
          if (!active.some((form: any) => form.id === id)) throw lost();
        }
        for (const f of active) {
          if (!safeId(f.id) || seen.has(f.id) || f.sessionID !== session.id) continue;
          const owner = running.get(f.metadata?.tool?.messageID);
          if (!owner) continue;
          const card = openCodeForm(f, session.id, owner);
          if (!card || !req.askUser) throw unavailable();
          seen.add(f.id);
          waiting.add(f.id);
          timers.hold(f.id);
          const finish = req.askUser(card.questions, (reply) => {
            if (server.signal.aborted) return false;
            if (!waiting.delete(f.id)) return false;
            timers.release(f.id);
            const answer = card.answer(reply);
            const url = path + 'form/' + f.id;
            const sent = answer ? api(url + '/reply', answer) : api(url, undefined, 'DELETE');
            const receipt = sent.then(() => {
              if (!answer) cancelled = true;
              acknowledge(f.id, true);
            }, () => { acknowledge(f.id, false); server.fail(); });
            replies.add(receipt);
            void receipt.then(() => replies.delete(receipt));
            return true;
          });
          forms.set(f.id, finish);
        }
      }
      const requests = (await api(path + 'permission')).data;
      for (const r of requests) {
        // Match `run --auto` only on full access. Explicitly denied tools never reach this endpoint.
        if (safeId(r.id) && r.sessionID === session.id) {
          await api(path + 'permission/' + r.id + '/reply', { decision: req.autonomy === 'full' ? 'once' : 'reject' });
        }
      }
      await sleep(waiting.size ? 800 : 200, undefined, { signal: server.signal });
    }
  } catch (e) {
    // A command has nothing to fall back on (P01S16C02 D5).
    if (req.native && !o.signal.aborted) throw commandError(server.signal.aborted ? lost() : e, o.label, attempted);
    if (!attempted && !o.signal.aborted) return false;
    throw server.signal.aborted || e instanceof TypeError ? lost() : e;
  } finally {
    writable = false;
    o.ready(false);
    if (req.inbox) delete req.inbox.writeMember;
    for (const id of forms.keys()) acknowledge(id, false);
    mcp?.close();
    await server.close();
  }
}
