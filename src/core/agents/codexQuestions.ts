import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { t } from '../../i18n';
import { memberName, memberTools } from './memberTools';
import type { MemberTool, AskUser, Question, QuestionReply } from '../types';

export const askUserInstructions = 'When you need the user to answer, use the Harness ask_user tool, not request_user_input_async. ' +
  'If the script is still running, keep calling wait on the same cell until the tool returns. Do not end the turn or ask again while waiting.';

const tool = {
  name: 'ask_user',
  description: askUserInstructions + ' Use one form with unique question IDs. Omit options for free text. Answers enter conversation history. Never ask for secrets or permissions.',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: 'object', required: ['questions'], additionalProperties: false,
    properties: {
      questions: {
        type: 'array', minItems: 1, items: {
          type: 'object', required: ['id', 'question'], additionalProperties: false,
          properties: {
            id: { type: 'string' }, question: { type: 'string' }, header: { type: 'string' },
            options: { type: 'array', items: {
              type: 'object', required: ['label'], additionalProperties: false,
              properties: { label: { type: 'string' }, value: { type: 'string' }, description: { type: 'string' } },
            } },
            multiSelect: { type: 'boolean' }, allowOther: { type: 'boolean', default: true },
          },
        },
      },
    },
  },
};

const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const object = (v: any, fields: object) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every((k) => Object.hasOwn(fields, k));

function confidential(input: any): boolean {
  const marked = (value: any) => value && typeof value === 'object' &&
    Object.keys(value).some((k) => /secret|password|sensitive|confidential/i.test(k));
  return marked(input) || (Array.isArray(input?.questions) && input.questions.some((q: any) =>
    marked(q) || (Array.isArray(q?.options) && q.options.some(marked))));
}

function form(input: any) {
  const fields = tool.inputSchema.properties.questions.items.properties;
  if (!object(input, tool.inputSchema.properties) || !Array.isArray(input.questions) || !input.questions.length) return;
  const questions: Question[] = [];
  const keys = new Set<string>();
  for (const q of input.questions) {
    // Reject the entire form on unknown fields, including secret/password annotations.
    if (!object(q, fields) || !text(q.id) || keys.has(q.id) || !text(q.question) ||
        (q.header !== undefined && typeof q.header !== 'string') ||
        (q.options !== undefined && !Array.isArray(q.options)) ||
        (q.multiSelect !== undefined && typeof q.multiSelect !== 'boolean') ||
        (q.allowOther !== undefined && typeof q.allowOther !== 'boolean')) return;
    keys.add(q.id);
    const options: Question['options'] = [];
    const values = new Set<string>();
    for (const opt of q.options ?? []) {
      if (!object(opt, fields.options.items.properties) || !text(opt.label) || options.some((o) => o.label === opt.label) ||
          (opt.description !== undefined && typeof opt.description !== 'string') ||
          (opt.value !== undefined && !text(opt.value)) || values.has(opt.value ?? opt.label)) return;
      values.add(opt.value ?? opt.label);
      options.push({ id: String(options.length), label: opt.label, description: opt.description });
    }
    // Keep CLI keys and wire values out of the webview's answer map.
    questions.push({ id: String(questions.length), prompt: q.question, header: q.header, options,
      multiple: !!q.multiSelect, allowOther: !options.length || q.allowOther !== false });
  }
  const answer = (reply: QuestionReply) => {
    if ('cancel' in reply) return { status: 'cancelled' };
    const answers = questions.map((q, i) => {
      const a = reply.answers[q.id];
      const source = input.questions[i];
      const values = a.options.map((id) => {
        const o = source.options[Number(id)];
        return o.value ?? o.label;
      });
      if (a.text) values.push(a.text);
      return [source.id, values];
    });
    return { status: 'answered', answers: Object.fromEntries(answers) };
  };
  return { questions, answer };
}

type Call = {
  name: string;
  member?: MemberTool;
  args: unknown;
  form?: ReturnType<typeof form>;
  ask: AskUser;
  finish?: (accepted: boolean) => void;
  response?: ServerResponse;
  sent?: string;
};
const key = (thread: string, turn: string, call: string) => JSON.stringify([thread, turn, call]);

/**
 * Private, stateless HTTP MCP endpoint for one app-server process. Both thread/start and
 * thread/resume accept this override. No tools are persisted in the user's configuration.
 * A call needs both a matching app-server item and the original HTTP request. Neither the
 * MCP client ID (often 2 on every thread) nor the form's keys are globally unique.
 */
export class CodexQuestions {
  readonly name = 'harness_' + randomUUID().replaceAll('-', '').slice(0, 16);
  private readonly path = '/' + randomUUID();
  private readonly http = createServer((req, res) => {
    res.on('error', () => res.destroy());
    void this.receive(req, res).catch(() => res.destroy());
  });
  private readonly active = new Map<string, Call>();
  private readonly early = new Map<string, () => void>();
  private opening?: Promise<Record<string, object>>;
  private host = '';
  private closed = false;

  async config(members = false): Promise<Record<string, object>> {
    const config = await this.listen();
    if (!members) return config;
    const key = 'mcp_servers.' + this.name;
    return { [key]: { ...config[key], enabled_tools: [tool.name, ...memberTools.map((t) => t.name)] } };
  }

  private listen(): Promise<Record<string, object>> {
    return this.opening ??= new Promise((resolve, reject) => {
      this.http.once('error', reject);
      this.http.listen(0, '127.0.0.1', () => {
        const addr = this.http.address();
        if (this.closed || !addr || typeof addr === 'string') {
          this.http.close();
          return reject(new Error(t().question.codexUnavailable));
        }
        this.host = '127.0.0.1:' + addr.port;
        resolve({ ['mcp_servers.' + this.name]: {
          url: 'http://' + this.host + this.path, tool_timeout_sec: 86400, enabled_tools: [tool.name],
          default_tools_approval_mode: 'approve',
        } });
      });
    });
  }

  // Track the item on the app-server connection before accepting its MCP call.
  start(thread: string, turn: string, item: any, ask: AskUser, warn: (s: string) => void, member?: MemberTool): () => void {
    const k = key(thread, turn, item.id);
    const call: Call = { name: item.tool, member, args: item.arguments, form: item.tool === tool.name ? form(item.arguments) : undefined, ask };
    this.active.set(k, call);
    if (item.tool === tool.name && !call.form) warn(confidential(call.args) ? t().question.codexConfidential : t().question.codexInvalid);
    this.early.get(k)?.();
    return () => this.finish(k);
  }

  // A valid form with no matching HTTP request means this CLI could not deliver the question.
  completed(thread: string, turn: string, item: any): boolean {
    const k = key(thread, turn, item.id);
    const call = this.active.get(k);
    this.finish(k, item);
    return !call || (!call.form && !memberName(call.name)) || !!call.response;
  }

  private finish(k: string, item?: any): void {
    const call = this.active.get(k);
    if (!call) return;
    this.active.delete(k);
    const res = call.response;
    if (res && !res.writableEnded) res.destroy();
    call.finish?.(!!call.sent && item?.status === 'completed' && !item.error &&
      item.result?.content?.[0]?.type === 'text' && item.result.content[0].text === call.sent);
  }

  close(): void {
    this.closed = true;
    for (const k of this.active.keys()) this.finish(k);
    for (const wake of this.early.values()) wake();
    this.http.close();
    this.http.closeAllConnections();
  }

  private async receive(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.url !== this.path || req.headers.host !== this.host || req.headers.origin !== undefined) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'POST') return void res.writeHead(405).end();
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return void res.writeHead(415).end();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      if ((size += chunk.length) > 256 * 1024) return void res.writeHead(413).end();
      chunks.push(chunk);
    }
    let m;
    try { m = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return void res.writeHead(400).end(); }
    if (m?.jsonrpc !== '2.0') return void res.writeHead(400).end();
    if (m.id === undefined) return void res.writeHead(202).end();
    if (!text(m.id) && !Number.isSafeInteger(m.id)) return void res.writeHead(400).end();
    const send = (body: object) => {
      if (this.closed || res.destroyed || res.writableEnded) return false;
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...body }));
      return true;
    };
    const p = m.params;
    if (m.method === 'initialize') {
      send({ result: { protocolVersion: p?.protocolVersion, capabilities: { tools: {} }, instructions: askUserInstructions, serverInfo: { name: this.name, version: '1' } } });
    } else if (m.method === 'tools/list') send({ result: { tools: [tool, ...memberTools] } });
    else if (m.method === 'ping') send({ result: {} });
    else if (m.method === 'tools/call' && (p?.name === tool.name || memberName(p?.name))) {
      const reject = (reason = 'Question unavailable. Do not retry automatically.') =>
        send({ result: { isError: true, content: [{ type: 'text', text: reason }] } });
      const meta = p._meta;
      const turn = meta?.['x-codex-turn-metadata'];
      if (!text(meta?.threadId) || !text(meta.callId) || !text(turn?.turn_id) || turn.thread_id !== meta.threadId) return void reject();
      const k = key(meta.threadId, turn.turn_id, meta.callId);
      // The two transports can be scheduled in either order.
      if (!this.active.has(k) && !this.early.has(k) && !this.closed) {
        await new Promise<void>((resolve) => {
          const wake = () => { clearTimeout(timer); this.early.delete(k); resolve(); };
          const timer = setTimeout(wake, 1500);
          this.early.set(k, wake);
        });
      }
      const call = this.active.get(k);
      const parsed = call?.form;
      if (!call || call.name !== p.name || call.response || res.destroyed || !isDeepStrictEqual(call.args, p.arguments)) return void reject();
      if (!parsed && !(memberName(p.name) && call.member)) return void reject(confidential(call.args)
        ? 'Confidential questions are not supported. Never request secrets or retry this form.'
        : 'Invalid form. Check the schema, unique question IDs and distinct option labels and values. Correct the form before retrying.');
      call.response = res;
      res.on('close', () => { if (!res.writableEnded) this.finish(k); });
      const publish = (data: object) => {
        const value = JSON.stringify(data);
        call.sent = value;
        return send({ result: { content: [{ type: 'text', text: value }] } });
      };
      if (parsed) call.finish = call.ask(parsed.questions, (reply) => publish(parsed.answer(reply)));
      else if (memberName(p.name) && call.member) call.finish = call.member(p.name, p.arguments, publish);
    } else send({ error: { code: -32601, message: 'Unsupported method' } });
  }
}
