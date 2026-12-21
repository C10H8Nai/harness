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

const unavailable = () => Error(t().question.opencodeUnavailable);
const lost = () => Error(t().question.opencodeLost);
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

  async api(path: string, body?: object, method = body ? 'POST' : 'GET'): Promise<any> {
    const response = await fetch(this.base + '/api/' + path, {
      method, redirect: 'error', signal: AbortSignal.any([this.signal, AbortSignal.timeout(10000)]),
      headers: { Authorization: this.auth, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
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

/** Only return false before the first input is attempted. A missing receipt is never a reason to replay. */
export async function runInteractive(o: Options): Promise<boolean> {
  const { req, timers, handle } = o;
  const server = new PrivateServer(o.signal);
  const mcp = req.memberTool && new OpenCodeMembers(req.memberTool, req.cwd);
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
    const config = JSON.parse(o.config(req.textTurn ? [] : ['question', ...(mcp?.names ?? [])]));
    if (req.textTurn) {
      // Even full-access agents can have the question tool enabled in their own config.
      const deny = { action: 'question', resource: '*', effect: 'deny' };
      config.permissions.push(deny);
      for (const id of o.agents) config.agents[id].permissions.push(deny);
    }
    if (mcp) config.mcp = await mcp.listen();
    await server.start(o.binary, req.cwd, { ...o.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) });
    const api = server.api.bind(server);
    const model = req.model?.match(/^([^/]+)\/([^#]+)(?:#(.+))?$/);
    if (req.model && !model) throw unavailable();
    const selected = model && { providerID: model[1], id: model[2], variant: model[3] };
    const matches = (actual: any) => !selected || (actual?.providerID === selected.providerID &&
      actual.id === selected.id && (!selected.variant || selected.variant === actual.variant));
    if (req.sessionId && !safeId(req.sessionId)) throw unavailable();
    const { data: session } = req.sessionId ? await api('session/' + req.sessionId) :
      // The automatic title request forces reasoning_effort=none, which some LM Studio templates reject.
      await api('session', { location: { directory: req.cwd }, agent: o.agent, model: selected ?? undefined,
        title: req.sessionTitle?.trim() || 'Harness ' + new Date().toISOString() });
    if (!safeId(session.id) || (req.sessionId && session.id !== req.sessionId) ||
        !session.location?.directory || resolve(session.location.directory) !== resolve(req.cwd) || session.permissions?.length) throw unavailable();
    const root = 'session/' + session.id;
    const path = root + '/';
    // The server registers built-ins before loading the location's config and MCP servers.
    for (let i = 0; ; i++) {
      const { data } = await api('agent');
      const connected = !mcp || (await api('mcp')).data.some((x: any) => x.name === mcp.name && x.status?.status === 'connected');
      if (connected && o.agents.every((id) => data.some((x: any) => x.id === id))) break;
      if (i >= 50) throw unavailable();
      await sleep(100, undefined, { signal: server.signal });
    }
    if ((await api(path + 'form')).data.length) throw unavailable();
    if (o.agent && session.agent !== o.agent) await api(path + 'agent', { agent: o.agent });
    if (!matches(session.model)) {
      await api(path + 'model', { model: selected });
    }
    const checked = (await api(root)).data;
    if (checked.id !== session.id || (o.agent && checked.agent !== o.agent) ||
        !matches(checked.model)) throw unavailable();

    async function prompt(text: string): Promise<string> {
      const { data } = await api(path + 'prompt', { text, delivery: 'steer' });
      if (data?.sessionID !== session.id || data.type !== 'user' || !safeId(data.id)) throw lost();
      return data.id;
    }
    attempted = true;
    let cancelled = false;
    if (req.textTurn && !req.textTurn()) throw Error(t().question.localUnavailable);
    // How to use them is in the standing rules. Named here too, or a local model at times answers as if it had none.
    let first = await prompt(req.textTurn ? o.prompt : turnText(req.turn ?? o.prompt, { tools: ['question', ...(mcp?.names ?? [])] }));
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
        if (idle.outcome !== 'succeeded') throw Error(idle.error?.message || t().question.opencodeLost);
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
