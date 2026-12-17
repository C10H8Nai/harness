import { t } from '../../i18n';
import type { AskUser, Question, QuestionReply } from '../types';
import { AcpError } from './connection';

function only(obj: any, ...keys: string[]): boolean {
  return !!obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every((k) => keys.includes(k));
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

// Accept only the choice schemas observed from agy. Ignoring a constraint or turning an
// unrelated free-form field into Other would change the question the user is answering.
function parse(schema: any): Question[] | undefined {
  if (!only(schema, 'type', 'properties') || schema.type !== 'object') return;
  const fields = schema.properties;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return;
  const questions: Question[] = [];
  for (const id of Object.keys(fields)) {
    if (/^q[1-9]\d*_other$/.test(id) && Object.hasOwn(fields, id.slice(0, -6))) continue;
    if (!/^q[1-9]\d*$/.test(id)) return;
    const field = fields[id];
    if (!text(field?.title)) return;
    const multiple = field.type === 'array';
    if (multiple ? !only(field, 'type', 'title', 'items') || !only(field.items, 'anyOf')
      : field.type !== 'string' || !only(field, 'type', 'title', 'oneOf')) return;
    const choices = multiple ? field.items.anyOf : field.oneOf;
    if (!Array.isArray(choices) || !choices.length) return;
    const options: Question['options'] = [];
    for (const o of choices) {
      if (!only(o, 'const', 'title') || !text(o.const) || !text(o.title) ||
          options.some((v) => v.id === o.const || v.label.trim() === o.title.trim())) return;
      options.push({ id: o.const, label: o.title });
    }
    const other = fields[id + '_other'];
    if (other !== undefined && (!only(other, 'type', 'title', 'description') ||
        other.type !== 'string' || other.title !== 'Other' || (other.description !== undefined && !text(other.description)))) return;
    questions.push({ id, prompt: field.title, options, multiple, allowOther: !!other });
  }
  return questions.length ? questions : undefined;
}

function result(questions: Question[], reply: QuestionReply) {
  if ('cancel' in reply) return { action: 'cancel' };
  const content: Record<string, string | string[]> = {};
  for (const q of questions) {
    const { options, text } = reply.answers[q.id];
    if (options.length) content[q.id] = q.multiple ? options : options[0];
    if (text) content[q.id + '_other'] = text;
  }
  return { action: 'accept', content };
}

type Receipt = 'completed' | 'failed' | 'interrupted';

/** Scoped to one connection. The RPC id routes the reply, the tool id confirms delivery. */
export class AcpForms {
  private readonly seen = new Set<string | number>();
  private readonly pending = new Map<string, (status: Receipt) => boolean>();

  constructor(private readonly ask: AskUser) {}

  /** A question still waits for its answer, or for the CLI to take the answer in. */
  get waiting(): boolean {
    return this.pending.size > 0;
  }

  open(id: string | number, params: any): Promise<unknown> {
    // A repeated packet must not answer (or reject) the original RPC a second time.
    if (this.seen.has(id)) return Promise.resolve(undefined);
    const tool = params.toolCallId;
    const meta = params._meta;
    const questions = only(params, 'sessionId', 'toolCallId', 'message', 'mode', 'requestedSchema', '_meta') &&
      (meta === undefined || (meta !== null && typeof meta === 'object' && !Array.isArray(meta))) &&
      params.mode === 'form' && parse(params.requestedSchema);
    if (!questions || !text(tool) || (typeof id !== 'number' && !text(id)) || this.pending.has(tool)) {
      throw new AcpError('elicitation/create', -32602, t().question.geminiForm);
    }
    this.seen.add(id);
    return new Promise((resolve) => {
      let sent: 'accept' | 'cancel' | undefined;
      const finish = this.ask(questions, (reply) => {
        if (sent) return false;
        sent = 'cancel' in reply ? 'cancel' : 'accept';
        resolve(result(questions, reply));
        return true;
      });
      this.pending.set(tool, (status) => {
        if (!sent) resolve(undefined);
        // A declined tool can finish as failed. Losing the connection is never a receipt.
        const delivered = !!sent && (status === 'completed' || (sent === 'cancel' && status === 'failed'));
        finish(delivered);
        return delivered;
      });
    });
  }

  /** A confirmed cancellation completes the question even if the CLI marks the tool failed. */
  end(tool: string, status: Receipt): boolean {
    const finish = this.pending.get(tool);
    this.pending.delete(tool);
    return finish?.(status) ?? false;
  }

  close(): void {
    for (const tool of this.pending.keys()) this.end(tool, 'interrupted');
  }
}
