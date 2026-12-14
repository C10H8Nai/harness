import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { t } from '../../i18n';
import type { MemberTool, Question, QuestionReply } from '../types';
import { memberName, memberTools } from './memberTools';

/** Count active time across helpers and the run. Only validated, live user cards hold both clocks. */
export class OpenCodeTimers {
  private readonly holds = new Set<string>();
  private total?: NodeJS.Timeout;
  private quiet?: NodeJS.Timeout;
  private left: number;
  private idleLeft?: number;
  private started = 0;
  private last = 0;
  private closed = false;

  constructor(private readonly idle: number, max: number, private readonly expire: (limit: 'idle' | 'max') => void,
    private readonly now = () => performance.now()) {
    this.left = max * 1000;
    this.resume();
  }

  event(): void {
    if (this.closed || this.holds.size) return;
    clearTimeout(this.quiet);
    this.idleLeft = this.idle * 1000;
    this.armIdle();
  }

  private armIdle(): void {
    if (this.idleLeft === undefined) return;
    this.last = this.now();
    this.quiet = setTimeout(() => this.expire('idle'), this.idleLeft);
  }

  private resume(): void {
    this.started = this.now();
    this.total = setTimeout(() => this.expire('max'), this.left);
    this.armIdle();
  }

  hold(id: string): void {
    if (this.closed || this.holds.has(id)) return;
    this.holds.add(id);
    if (this.holds.size !== 1) return;
    const now = this.now();
    this.left -= now - this.started;
    if (this.idleLeft !== undefined) this.idleLeft -= now - this.last;
    clearTimeout(this.total);
    clearTimeout(this.quiet);
  }

  release(id: string): void {
    if (!this.closed && this.holds.delete(id) && !this.holds.size) this.resume();
  }

  endIdle(): void {
    clearTimeout(this.quiet);
    this.idleLeft = undefined;
  }

  close(): void {
    this.closed = true;
    this.holds.clear();
    clearTimeout(this.total);
    this.endIdle();
  }
}

// OpenCode's built-in question tool creates q0, q1, ... fields. Other forms (including
// plugin and credential forms) have no place in the conversation or in the timer registry.
export function openCodeForm(form: any, session: string, message: any) {
  const ref = form?.metadata?.tool;
  const call = message?.content?.find((c: any) => c.type === 'tool' && c.id === ref?.id);
  if (form?.sessionID !== session || form?.metadata?.kind !== 'question' || !form.id ||
      !ref || ref.messageID !== message?.id || call?.name !== 'question' || call.state?.status !== 'running' ||
      !Array.isArray(form.fields) || !form.fields.length) return;
  const questions: Question[] = [];
  const strings = (s: unknown): s is string => typeof s === 'string' && !!s.trim();
  for (const f of form.fields) {
    const n = questions.length;
    const prompt = f?.description || f?.title;
    if (f?.key !== 'q' + n || !strings(prompt) || (f.title !== undefined && !strings(f.title)) ||
        !['string', 'multiselect'].includes(f.type) || f.format || f.hidden || f.when ||
        (f.options !== undefined && !Array.isArray(f.options)) ||
        Object.keys(f).some((k) => /secret|password|sensitive|confidential/i.test(k))) return;
    const options: Question['options'] = [];
    for (const o of f.options ?? []) {
      if (!strings(o?.label) || !strings(o.value) || options.some((x) => x.label === o.label) ||
          (o.description !== undefined && typeof o.description !== 'string')) return;
      options.push({ id: String(options.length), label: o.label, description: o.description });
    }
    questions.push({ id: String(n), prompt, header: f.title, options, multiple: f.type === 'multiselect',
      allowOther: !options.length || f.custom === true });
  }
  const answer = (reply: QuestionReply) => {
    if ('cancel' in reply) return;
    return { answer: Object.fromEntries(questions.map((q, i) => {
      const f = form.fields[i];
      const a = reply.answers[q.id];
      const values = a.options.map((key) => f.options[Number(key)].value);
      if (a.text) values.push(a.text);
      return [f.key, q.multiple ? values : values.join(', ')];
    })) };
  };
  return { questions, answer };
}

type Call = { name: 'ask_member' | 'reply_member'; args: unknown; result(value: object): boolean };

/** Tool names form part of the model's cached prefix: the same in every run of a folder. Only the private endpoint changes. */
export function memberToolNames(scope: string): { server: string; tools: string[] } {
  const server = 'h' + createHash('sha256').update(scope).digest('hex').slice(0, 16);
  return { server, tools: memberTools.map((tool) => server + '_' + tool.name) };
}

/** One loopback MCP endpoint per run. A call also needs a matching live session tool invocation. */
export class OpenCodeMembers {
  readonly name: string;
  readonly names: string[];
  private readonly path = '/' + randomUUID();
  private readonly server = createServer((req, res) => {
    res.on('error', () => res.destroy());
    void this.receive(req, res).catch(() => res.destroy());
  });
  private host = '';
  private readonly pending = new Map<string | number, Call>();
  private readonly active = new Map<string, (ok: boolean) => void>();
  private readonly seen = new Set<string>();

  constructor(private readonly tool: MemberTool, scope = 'default') {
    ({ server: this.name, tools: this.names } = memberToolNames(scope));
  }

  async listen(): Promise<object> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') throw Error(t().question.opencodeUnavailable);
    this.host = '127.0.0.1:' + addr.port;
    return { servers: { [this.name]: { type: 'remote', url: 'http://' + this.host + this.path, oauth: false,
      protocol: 'legacy', codemode: false, timeout: { execution: 86400000 } } } };
  }

  private async receive(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.host !== this.host || req.url !== this.path || req.headers.origin || req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 1024 * 1024) return void res.writeHead(413).end();
    }
    const { id, method, params } = JSON.parse(raw);
    if (id == null) return void res.writeHead(202).end();
    const result = (value: object) => {
      if (res.destroyed || res.writableEnded) return false;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: value }));
      return true;
    };
    if (method === 'initialize') {
      result({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: this.name, version: '1' } });
    } else if (method === 'tools/list') {
      result({ tools: memberTools });
    } else if (method === 'tools/call' && memberName(params?.name) && !this.pending.has(id)) {
      const call: Call = { name: params.name, args: params.arguments,
        result: (value) => result({ content: [{ type: 'text', text: JSON.stringify(value) }] }) };
      this.pending.set(id, call);
      res.on('close', () => { if (this.pending.get(id) === call) this.pending.delete(id); });
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method or tool' },
      }));
    }
  }

  observe(message: string, part: any): void {
    const key = message + '/' + part.id;
    const finish = this.active.get(key);
    const status = part.state?.status;
    if (finish && (status === 'completed' || status === 'error')) {
      this.active.delete(key);
      finish(status === 'completed');
    }
    if (status !== 'running' || this.seen.has(key)) return;
    for (const [id, call] of this.pending) {
      if (part.name !== this.name + '_' + call.name || !isDeepStrictEqual(part.state.input, call.args)) continue;
      this.pending.delete(id);
      this.seen.add(key);
      this.active.set(key, this.tool(call.name, call.args, call.result));
      break;
    }
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
    this.pending.clear();
    for (const finish of this.active.values()) finish(false);
    this.active.clear();
  }
}
