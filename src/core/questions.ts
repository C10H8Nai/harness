import { randomUUID } from 'node:crypto';
import type { AskUser, ChatMessage, Question, QuestionCard, QuestionReply, Selection } from './types';

// Interactive runs opt in. A tool restriction, one-shot purpose or command always wins.
export function acceptsQuestions(run: { ephemeral?: boolean; jsonSchema?: object; noTools?: boolean; native?: object; side?: boolean }): boolean {
  return !run.ephemeral && !run.jsonSchema && !run.noTools && !run.native && !run.side;
}

/** Check against the host's original form, including keys the webview did not render. */
export function invalid(questions: Question[], reply: QuestionReply): string | undefined {
  if (reply && typeof reply === 'object' && Object.keys(reply).length === 1) {
    if ('cancel' in reply && reply.cancel === true) return;
    if ('answers' in reply && reply.answers && !Array.isArray(reply.answers) && typeof reply.answers === 'object' &&
        Object.keys(reply.answers).length === questions.length) {
      for (const q of questions) {
        const a = Object.hasOwn(reply.answers, q.id) && reply.answers[q.id];
        if (!a || !Array.isArray(a.options) || (a.text !== undefined && typeof a.text !== 'string')) return q.id;
        const choices = new Set(a.options);
        if (choices.size !== a.options.length || a.options.some((id) => !q.options.some((o) => o.id === id))) return q.id;
        const custom = !!a.text?.trim();
        if (a.text !== undefined && (!custom || (q.options.length && !q.allowOther))) return q.id;
        // A note supplements the selection without occupying a second radio slot.
        if ((!choices.size && !custom) || (!q.multiple && choices.size > 1)) return q.id;
      }
      return;
    }
  }
  return questions[0].id;
}

export function interruptQuestions(message: ChatMessage): void {
  for (const card of message.questions ?? []) {
    if (card.status === 'waiting' || card.status === 'sending') {
      card.status = 'interrupted';
      delete card.invalid;
    }
  }
}

// Both registries can take turns at the same part boundary without appending a message.
export function questionCuts(latest: () => string | undefined) {
  let order = 0;
  return (owner: ChatMessage, card?: string) => {
    (owner.questionCuts ??= []).push({
      at: owner.parts.length, after: latest() ?? owner.id,
      order: ++order, steers: owner.splits?.length ?? 0, card,
    });
  };
}

interface Pending {
  owner: ChatMessage;
  submit(reply: QuestionReply): void;
  finish(accepted: boolean): void;
}

/** One registry per conversation owner. No transport identifiers or in-flight replies are serialized. */
export class Questions {
  private readonly pending = new Map<string, Pending>();

  // A relay must see only the user's selections for its own request, never earlier forms or member replies.
  private readonly selections = new WeakMap<ChatMessage, string[]>();
  answersFor(source: ChatMessage): readonly string[] {
    return this.selections.get(source) ?? [];
  }

  readonly secrets = new Set<string>();
  constructor(private readonly changed: () => void, private readonly cut = questionCuts(() => undefined)) {}

  forRun(owner: ChatMessage, signal: AbortSignal, source?: () => ChatMessage | undefined): AskUser {
    signal.addEventListener('abort', () => this.close(owner), { once: true });
    return (questions, send) => {
      if (signal.aborted || !questions.length) return () => {};
      // A message sent ahead may change the active source before this form is answered.
      const request = source?.();
      const card: QuestionCard = { id: randomUUID(), questions, status: 'waiting' };
      (owner.questions ??= []).push(card);
      this.cut(owner, card.id);
      let display: Record<string, Selection> | undefined;
      const finish = (accepted: boolean) => {
        if (!this.pending.delete(card.id)) return;
        if (card.status === 'waiting') this.cut(owner);
        delete card.invalid;
        if (!accepted || card.status !== 'sending') card.status = 'interrupted';
        else if (!display) card.status = 'cancelled';
        else {
          card.status = 'answered';
          card.answers = display;
          if (request) {
            const selections = this.selections.get(request) ?? [];
            for (const q of questions) {
              const a = display[q.id];
              if (q.secret || !a) continue;
              if (a.text) selections.push(a.text);
              for (const option of q.options) if (a.options.includes(option.id)) selections.push(option.label);
            }
            this.selections.set(request, selections);
          }
        }
        display = undefined;
        this.changed();
      };
      const submit = (reply: QuestionReply) => {
        if (signal.aborted || card.status !== 'waiting') return;
        const bad = invalid(questions, reply);
        if (bad !== undefined) {
          card.invalid = bad;
          return this.changed();
        }
        delete card.invalid;
        card.status = 'sending';
        // The CLI can resume streaming before it acknowledges receipt.
        this.cut(owner);
        if ('answers' in reply) {
          for (const q of questions) if (q.secret) {
            const a = reply.answers[q.id];
            for (const value of [...a.options, a.text]) if (value) this.secrets.add(value);
          }
          display = Object.fromEntries(questions.filter((q) => !q.secret).map((q) => {
            const { options, text } = reply.answers[q.id];
            return [q.id, { options, text }];
          }));
        }
        this.changed();
        try {
          if (!send(reply)) finish(false);
        } catch {
          finish(false);
        }
      };
      this.pending.set(card.id, { owner, submit, finish });
      this.changed();
      return finish;
    };
  }

  answer(id: string, reply: QuestionReply): void {
    this.pending.get(id)?.submit(reply);
  }

  close(owner?: ChatMessage): void {
    for (const entry of this.pending.values()) if (!owner || entry.owner === owner) entry.finish(false);
  }
}
