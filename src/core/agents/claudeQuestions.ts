import { randomUUID } from 'node:crypto';
import type { StdinPipe } from '../proc';
import type { AskUser, MemberTool, Question, QuestionReply } from '../types';
import { memberName, offered } from './memberTools';

const cancelled = 'The user cancelled this question. Continue without an answer.';
const tool = {
  name: 'ask_user',
  description: 'Ask the user for information or a decision and wait. Omit options for text. Never request credentials or tool permissions.',
  inputSchema: {
    type: 'object',
    properties: {
      questions: {
        type: 'array', minItems: 1, items: {
          type: 'object', required: ['question'], properties: {
            question: { type: 'string' }, header: { type: 'string' },
            options: { type: 'array', items: { type: 'object', required: ['label'], properties: {
              label: { type: 'string' }, description: { type: 'string' },
            } } },
            multiSelect: { type: 'boolean' }, allowOther: { type: 'boolean', default: true, description: 'Set false to restrict answers to the listed choices.' },
          },
        },
      },
    },
    required: ['questions'],
  },
};

// Claude keys native answers by question text. Duplicate prompts or labels would lose data.
function parse(input: any, native = false): Question[] | undefined {
  if (!Array.isArray(input?.questions) || !input.questions.length) return;
  const questions: Question[] = [];
  for (const q of input.questions) {
    if (typeof q?.question !== 'string' || !q.question.trim() || questions.some((x) => x.prompt === q.question) ||
        q.secret || q.isSecret || (q.header !== undefined && typeof q.header !== 'string') ||
        (q.multiSelect !== undefined && typeof q.multiSelect !== 'boolean') ||
        (q.allowOther !== undefined && typeof q.allowOther !== 'boolean')) return;
    const options: Question['options'] = [];
    if (q.options !== undefined && !Array.isArray(q.options)) return;
    for (const o of q.options ?? []) {
      if (typeof o?.label !== 'string' || !o.label.trim() || options.some((x) => x.label === o.label) ||
          (o.description !== undefined && typeof o.description !== 'string')) return;
      options.push({ id: String(options.length), label: o.label, description: o.description });
    }
    questions.push({
      id: String(questions.length), header: q.header, prompt: q.question, options,
      multiple: !!q.multiSelect, allowOther: !options.length || native || q.allowOther !== false,
    });
  }
  return questions;
}

function values(q: Question, reply: Extract<QuestionReply, { answers: unknown }>): string[] {
  const a = reply.answers[q.id];
  return [...a.options.map((id) => q.options[Number(id)].label), ...(a.text ? [a.text] : [])];
}

type Request = {
  use: string;
  finish: (accepted: boolean) => void;
  sent?: 'answer' | 'cancel';
  native: boolean;
};

/** Lives for one CLI process. Native forms and the private SDK tool share the same card protocol. */
export class ClaudeQuestions {
  private pipe?: Pick<StdinPipe, 'write'>;
  private readonly server = 'harness_' + randomUUID().replaceAll('-', '');
  private readonly requests = new Map<string, Request>();
  private readonly seen = new Set<string>();
  private readonly tools = new Set<string>();

  constructor(private readonly ask: AskUser, private readonly member?: MemberTool, private readonly names?: Parameters<MemberTool>[0][]) {}

  // The card already shows this interaction. A native cancel yields an error tool_result.
  isQuestionTool(name: string): boolean {
    return name === 'AskUserQuestion' || name === 'mcp__' + this.server + '__ask_user' ||
      (!!this.member && offered(this.names).some((tool) => name === 'mcp__' + this.server + '__' + tool.name));
  }

  configure(args: string[], readonly: boolean): void {
    // dontAsk denies AskUserQuestion even when allow-listed. Only allow this run's SDK tool.
    const name = 'mcp__' + this.server + '__ask_user';
    args.push('--permission-prompt-tool', 'stdio', '--mcp-config',
      JSON.stringify({ mcpServers: { [this.server]: { type: 'sdk', name: this.server } } }));
    if (readonly) args.push('--disallowedTools', 'AskUserQuestion');
    args.push('--allowedTools', name, ...(this.member ? offered(this.names).map((t) => 'mcp__' + this.server + '__' + t.name) : []));
  }

  open = (pipe: Pick<StdinPipe, 'write'>) => { this.pipe = pipe; };

  handle(ev: any): void {
    if (!this.pipe) return;
    if (ev?.type === 'result' && !ev.parent_tool_use_id) {
      // A background task can keep this process alive for another turn, but not this turn's requests.
      for (const id of this.requests.keys()) this.finish(id, false);
    } else if (ev?.type === 'control_cancel_request') {
      this.finish(ev.request_id, false);
    } else if (ev?.type === 'user' && Array.isArray(ev.message?.content)) {
      for (const block of ev.message.content) {
        if (block?.type !== 'tool_result') continue;
        for (const [id, req] of this.requests) {
          if (req.use !== block.tool_use_id) continue;
          const denied = req.sent === 'cancel' && req.native;
          this.finish(id, !!req.sent && (denied ? !!block.is_error && block.content === cancelled : !block.is_error));
        }
      }
    } else if (ev?.type === 'control_request' && typeof ev.request_id === 'string' && !this.seen.has(ev.request_id)) {
      const id = ev.request_id;
      this.seen.add(id);
      const r = ev.request;
      const respond = (response: object) => this.pipe?.write(JSON.stringify({
        type: 'control_response', response: { subtype: 'success', request_id: id, response },
      }) + '\n') ?? false;
      if (r?.subtype === 'can_use_tool') {
        const use = r.tool_use_id;
        const deny = (message: string) => respond({ behavior: 'deny', message, toolUseID: use });
        if (r.tool_name !== 'AskUserQuestion') {
          deny('Permission to use ' + r.tool_name + ' has not been granted.');
          return;
        }
        // Native AskUserQuestion always offers Other, without an allowOther field.
        const qs = parse(r.input, true);
        if (!qs || !this.register(id, use, true, qs, (reply) => {
          if ('cancel' in reply) return deny(cancelled);
          const answers = Object.fromEntries(qs.map((q) => [q.prompt, values(q, reply).join(', ')]));
          return respond({ behavior: 'allow', updatedInput: { ...r.input, answers }, toolUseID: use });
        })) deny('Not an available user question.');
      } else if (r?.subtype === 'mcp_message' && r.server_name === this.server) {
        const msg = r.message;
        const result = (data: object) => respond({ mcp_response: { jsonrpc: '2.0', id: msg?.id, result: data } });
        if (msg?.id == null) {
          respond({ mcp_response: {} });
        } else if (msg.method === 'initialize') {
          result({ protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} },
            serverInfo: { name: this.server, version: '1.0' } });
        } else if (msg.method === 'tools/list') {
          result({ tools: this.member ? [tool, ...offered(this.names)] : [tool] });
        } else if (msg.method === 'tools/call' && this.member && memberName(msg.params?.name, this.names)) {
          const use = msg.params._meta?.['claudecode/toolUseId'];
          if (typeof use !== 'string' || !use || this.tools.has(use)) {
            result({ isError: true, content: [{ type: 'text', text: 'Invalid member tool request.' }] });
            return;
          }
          this.tools.add(use);
          const req: Request = { use, native: false, finish: () => {} };
          this.requests.set(id, req);
          req.finish = this.member(msg.params.name, msg.params.arguments, (data) => {
            req.sent = 'answer';
            return result({ content: [{ type: 'text', text: JSON.stringify(data) }] });
          });
        } else if (msg.method === 'tools/call' && msg.params?.name === tool.name) {
          const qs = parse(msg.params.arguments);
          const use = msg.params._meta?.['claudecode/toolUseId'];
          if (!qs || !this.register(id, use, false, qs, (reply) => {
            const data = 'cancel' in reply ? { status: 'cancelled' } :
              { answers: qs.map((q) => ({ question: q.prompt, values: values(q, reply) })) };
            return result({ content: [{ type: 'text', text: JSON.stringify(data) }] });
          })) result({ isError: true, content: [{ type: 'text', text: 'Invalid or unsupported question.' }] });
        } else {
          respond({ mcp_response: { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unknown method' } } });
        }
      } else {
        this.pipe?.write(JSON.stringify({ type: 'control_response',
          response: { subtype: 'error', request_id: id, error: 'Unsupported request' } }) + '\n');
      }
    }
  }

  private register(id: string, use: unknown, native: boolean, qs: Question[], send: (reply: QuestionReply) => boolean): boolean {
    if (typeof use !== 'string' || !use || this.tools.has(use)) return false;
    this.tools.add(use);
    const req: Request = { use, native, finish: () => {} };
    this.requests.set(id, req);
    req.finish = this.ask(qs, (reply) => {
      req.sent = 'cancel' in reply ? 'cancel' : 'answer';
      return send(reply);
    });
    return true;
  }

  private finish(id: string, accepted: boolean): void {
    const req = this.requests.get(id);
    this.requests.delete(id);
    req?.finish(accepted);
  }

  close(): void {
    this.pipe = undefined;
    for (const id of this.requests.keys()) this.finish(id, false);
  }
}
