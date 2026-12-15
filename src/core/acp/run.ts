import { t } from '../../i18n';
import { shortPath } from '../agents/claude';
import { type Logger, truncate } from '../proc';
import { quotaError } from '../quota';
import type { AgentEvent, AskUser, RunOutcome, Usage } from '../types';
import { AcpConnection, AcpError } from './connection';
import { AcpForms } from './forms';
import type { PermissionPolicy } from './permission';

/** After a stop, how long the CLI gets to answer the cancelled prompt before its process tree is ended. */
const CANCEL_GRACE_MS = 5000;
/**
 * agy reports a spent quota as an ordinary reply that ends with end_turn, not as an error (1.5.29, seen live):
 * "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 32h18m20s."
 */
const QUOTA_NOTICE = '⚠ Individual quota reached';

export interface AcpTurnSpec {
  /** The CLI's name in messages ("agy"). */
  cli: string;
  binary: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Resume this session; a new one otherwise. */
  sessionId?: string;
  prompt: string;
  /** Config options to set after the session is created or resumed, in order (a model before its thought level). */
  config: (options: ConfigOption[]) => [string, string][];
  policy: PermissionPolicy;
  askUser?: AskUser;
  /**
   * `session/prompt` reports usage for that turn only. Unverified, a resumed session's figure may cover the whole
   * conversation, so only the first turn of a new session reports tokens (P01S17C01 task 1.2).
   */
  turnUsage: boolean;
  log: Logger;
  /** The turn can take more prompts from now on (P01S04C05); `send` is false once the turn is over. */
  onReady?: (send: (text: string) => boolean) => void;
}

export interface ConfigOption {
  id: string;
  currentValue?: string;
  options?: unknown[];
}

export interface AcpOutcome extends RunOutcome {
  /** The session's context window from the last `usage_update`. */
  window?: { used: number; size: number };
}

/**
 * One turn over the Agent Client Protocol, one process per turn (P01S17 D5): start the CLI, `initialize`, create or
 * resume the session as its capabilities allow (D10), set the config (D7), prompt, and close once the last prompt
 * sent in this turn has its reply (D6).
 */
export async function runAcpTurn(spec: AcpTurnSpec, onEvent: (e: AgentEvent) => void, signal: AbortSignal): Promise<AcpOutcome> {
  if (signal.aborted) return { ok: false, text: '', sessionId: spec.sessionId, error: t().cli.stopped };
  const s = new TurnState(spec, onEvent);
  const conn = new AcpConnection(spec.binary, spec.args, { cwd: spec.cwd, env: spec.env, log: spec.log }, s);
  let prompting = false;
  let killTimer: NodeJS.Timeout | undefined;
  const onAbort = () => {
    // A prompt in flight is cancelled the protocol's way, which ends its tools; otherwise there is nothing to wait for.
    s.closeForms();
    if (prompting && s.sessionId) conn.notify('session/cancel', { sessionId: s.sessionId });
    else conn.kill();
    killTimer = setTimeout(() => conn.kill(), CANCEL_GRACE_MS);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const clientCapabilities = spec.askUser ? { elicitation: { form: {} } } : {};
    const init = await conn.request('initialize', { protocolVersion: 1, clientCapabilities, clientInfo: { name: 'harness', version: '1' } });
    spec.log.info(`${spec.cli}: ACP ${init?.protocolVersion}, ${init?.agentInfo?.name ?? '?'} ${init?.agentInfo?.version ?? ''}`.trim());
    const caps = init?.agentCapabilities ?? {};
    const where = { cwd: spec.cwd, mcpServers: [] };
    let opened: any;
    if (spec.sessionId) {
      if (caps.sessionCapabilities?.resume) opened = await conn.request('session/resume', { ...where, sessionId: spec.sessionId });
      // Loading replays the whole conversation as updates before it answers: the session opens only after that.
      else if (caps.loadSession) opened = await conn.request('session/load', { ...where, sessionId: spec.sessionId });
      else {
        // Not "session not found": the orchestrator would start a new conversation in its place without a word.
        return { ok: false, text: '', sessionId: spec.sessionId, error: t().cli.cannotResume(spec.cli), sessionLost: false };
      }
      s.open(spec.sessionId, false);
    } else {
      opened = await conn.request('session/new', where);
      if (!opened?.sessionId) throw new Error(t().cli.noAnswer(spec.cli));
      s.open(String(opened.sessionId), true);
    }
    let options: ConfigOption[] = opened?.configOptions ?? [];
    for (const [configId, value] of spec.config(options)) {
      options = (await conn.request('session/set_config_option', { sessionId: s.sessionId, configId, value }))?.configOptions ?? options;
    }
    const current = (id: string) => options.find((o) => o.id === id)?.currentValue;
    const model = [current('model'), current('thought_level')].filter(Boolean).join('-');
    if (signal.aborted) return s.outcome(true);

    if (spec.askUser && init?.protocolVersion === 1) s.forms = new AcpForms(spec.askUser);
    prompting = true;
    await new Promise<void>((done) => {
      let open = 0;
      let over = false;
      const send = (text: string): boolean => {
        // A CLI that is gone rejects the prompt at once, which still ends the turn below.
        if (over) return false;
        open++;
        conn
          .request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text }] })
          .then(
            (reply) => s.replies.push(reply ?? {}),
            (e) => (s.failure ??= e),
          )
          .finally(() => {
            // Steering answers the earlier prompt with end_turn while the turn goes on (D6): only the last reply ends it.
            if (--open === 0) {
              over = true;
              done();
            }
          });
        return true;
      };
      send(spec.prompt);
      // The session ID first, as before: whoever listens keeps it before anything else of the turn.
      s.begin();
      if (model) onEvent({ kind: 'model', model });
      spec.onReady?.(send);
    });
    prompting = false;
    return s.outcome(signal.aborted);
  } catch (e) {
    s.failure ??= e;
    return s.outcome(signal.aborted);
  } finally {
    s.closeForms();
    signal.removeEventListener('abort', onAbort);
    await conn.close();
    clearTimeout(killTimer);
  }
}

/** Whether this text may still be, or already is, the start of agy's quota notice. */
function mayBeQuota(text: string): boolean {
  const s = text.trimStart();
  return QUOTA_NOTICE.startsWith(s) || s.startsWith(QUOTA_NOTICE);
}

/** The turn's events and result, fed by the connection's requests and notifications. */
class TurnState {
  sessionId?: string;
  replies: any[] = [];
  failure?: unknown;
  private fresh = false;
  private text = '';
  /** Whether the agent itself said anything: Harness's own notices don't make an answer. */
  private said = false;
  /** The start of a reply while it still reads like the quota notice: held back until it either is one or isn't. */
  private held?: string;
  private toolsSinceText = false;
  private lastMessage?: string;
  private readonly tools = new Map<string, boolean>();
  private readonly unknown = new Set<string>();
  private window?: { used: number; size: number };

  constructor(
    private readonly spec: AcpTurnSpec,
    private readonly emit: (e: AgentEvent) => void,
  ) {}

  open(id: string, fresh: boolean): void {
    this.sessionId = id;
    this.fresh = fresh;
  }

  /**
   * The conversation gets the prompt. Said now, not at the end: a turn cut off by a reload can still be resumed
   * (P01S13). Not when it opens: a model it refuses after that ends the run with nothing sent.
   */
  begin(): void {
    this.emit({ kind: 'session', id: this.sessionId! });
  }

  forms?: AcpForms;

  closeForms(): void {
    this.forms?.close();
    this.forms = undefined;
  }

  request(method: string, params: any, id: string | number): unknown {
    if (method === 'elicitation/create' && this.spec.askUser) {
      if (!this.forms || params?.sessionId !== this.sessionId || this.tools.get(params?.toolCallId)) {
        throw new AcpError(method, -32602, 'No matching live form request.');
      }
      try {
        return this.forms.open(id, params);
      } catch (e) {
        this.notice(t().question.geminiForm);
        throw e;
      }
    }
    if (method !== 'session/request_permission') throw new AcpError(method, -32601, `Method not found: ${method}`);
    const tc = params?.toolCall ?? {};
    const d = this.spec.policy(tc, this.spec.cwd);
    const kinds: { optionId: string; kind?: string }[] = params?.options ?? [];
    // Never "always": every request is judged on its own.
    const pick = d.allow ? kinds.find((o) => o.kind === 'allow_once') : (kinds.find((o) => o.kind === 'reject_once') ?? kinds.find((o) => /reject/.test(o.kind ?? '')));
    // Shown where it happened (D8), so a refusal stays visible even when the agent goes on talking.
    if (!d.allow) this.notice(t().cli.blocked(d.what));
    this.spec.log.info(`${this.spec.cli}: permission ${tc.kind ?? '?'} "${truncate(String(tc.title ?? ''), 80)}" → ${d.allow ? 'allowed' : 'refused'}`);
    return { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } };
  }

  notification(method: string, params: any): void {
    if (method !== 'session/update') return this.skip(method);
    // Nothing before the session is open: that is session/load replaying the history, which is not this turn.
    if (!this.sessionId || params?.sessionId !== this.sessionId) return;
    const u = params.update ?? {};
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text' && typeof u.content.text === 'string') this.addText(u.content.text, u.messageId);
        return;
      case 'tool_call':
      case 'tool_call_update':
        return this.tool(u);
      case 'usage_update':
        if (typeof u.used === 'number' && typeof u.size === 'number') this.window = { used: u.used, size: u.size };
        return;
      // Not shown, as in print mode: thoughts, the echo of our prompt, commands, modes, config, plans, titles.
      case 'agent_thought_chunk':
      case 'user_message_chunk':
      case 'available_commands_update':
      case 'current_mode_update':
      case 'config_option_update':
      case 'plan':
      case 'session_info_update':
        return;
      default:
        return this.skip(String(u.sessionUpdate));
    }
  }

  outcome(aborted: boolean): AcpOutcome {
    const held = this.held?.trimStart();
    const quota = held?.startsWith(QUOTA_NOTICE) && quotaError(held) ? held.slice(1).trim() : undefined;
    if (!quota) this.flush();
    const text = this.text.trim();
    // Once the session is open, a failure is about this turn (a model, a limit), never a reason to drop the session.
    const base = { text, sessionId: this.sessionId ?? this.spec.sessionId, usage: this.usage(), window: this.window, sessionLost: this.sessionId ? false : undefined };
    if (aborted) return { ...base, ok: false, error: t().cli.stopped };
    if (quota) return { ...base, ok: false, error: quota };
    if (this.failure) return { ...base, ok: false, error: this.failureText() };
    const stop = this.replies.at(-1)?.stopReason;
    // A cut-off answer keeps its text but is not a finished one to hand on.
    if (stop === 'max_tokens') return { ...base, ok: false, error: t().cli.maxTokens(this.spec.cli) };
    if (stop === 'max_turn_requests') return { ...base, ok: false, error: t().cli.maxTurns(this.spec.cli) };
    if (this.said && stop !== 'refusal' && stop !== 'cancelled') return { ...base, ok: true };
    return { ...base, ok: false, error: stop === 'cancelled' ? t().cli.stopped : t().cli.noAnswer(this.spec.cli) };
  }

  private addText(chunk: string, messageId?: string): void {
    if (this.held === undefined && (this.text || !chunk.trim() || !mayBeQuota(chunk))) return this.append(chunk, messageId);
    this.held = (this.held ?? '') + chunk;
    // As soon as it reads differently, it goes out as it came.
    if (!mayBeQuota(this.held)) this.flush();
  }

  private flush(): void {
    if (this.held === undefined) return;
    const held = this.held;
    this.held = undefined;
    this.append(held);
  }

  private append(chunk: string, messageId?: string): void {
    // Don't open the answer with a bare "\n".
    const delta = this.text || chunk.trim() ? chunk : '';
    if (!delta) return;
    const newBlock = this.text.trim().length > 0 && (this.toolsSinceText || (!!messageId && !!this.lastMessage && messageId !== this.lastMessage));
    this.text += (newBlock ? '\n\n' : '') + delta;
    this.toolsSinceText = false;
    this.said = true;
    if (messageId) this.lastMessage = messageId;
    this.emit({ kind: 'text', delta, newBlock });
  }

  /** Harness's own line in the answer, as a paragraph of its own. */
  private notice(line: string): void {
    this.flush();
    const newBlock = this.text.trim().length > 0;
    this.text += (newBlock ? '\n\n' : '') + line;
    // What the agent says next starts a new paragraph too.
    this.toolsSinceText = true;
    this.emit({ kind: 'text', delta: line, newBlock });
  }

  private tool(u: any): void {
    const id = String(u.toolCallId ?? '');
    if (!id) return;
    this.flush();
    if (!this.tools.has(id)) {
      this.tools.set(id, false);
      this.toolsSinceText = true;
      this.emit({ kind: 'tool', id, name: String(u.kind ?? 'tool'), detail: this.describe(u) });
    }
    if ((u.status === 'completed' || u.status === 'failed') && !this.tools.get(id)) {
      this.tools.set(id, true);
      const delivered = this.forms?.end(id, u.status);
      this.emit({ kind: 'tool_done', id, ok: u.status === 'completed' || !!delivered });
    }
  }

  private describe(u: any): string | undefined {
    const path = u.locations?.[0]?.path;
    if (u.kind !== 'execute' && typeof path === 'string') return shortPath(path, this.spec.cwd);
    return typeof u.title === 'string' && u.title ? truncate(u.title, 140) : undefined;
  }

  private usage(): Usage | undefined {
    const counted = this.replies.filter((r) => r?.usage);
    if (!counted.length || (!this.spec.turnUsage && !(this.fresh && this.replies.length === 1))) return undefined;
    // Mirrors the print-mode figures: cached reads are part of the input, thoughts part of the output.
    const sum = (k: string) => counted.reduce((n, r) => n + (Number(r.usage[k]) || 0), 0);
    return { input: sum('inputTokens') + sum('cachedReadTokens'), output: sum('outputTokens') + sum('thoughtTokens'), cached: sum('cachedReadTokens') };
  }

  private failureText(): string {
    const e = this.failure;
    const msg = e instanceof Error ? e.message : String(e);
    return e instanceof AcpError && e.code !== -32000 ? `${this.spec.cli}: ${msg}` : msg;
  }

  private skip(kind: string): void {
    if (this.unknown.has(kind)) return;
    this.unknown.add(kind);
    this.spec.log.info(`${this.spec.cli}: ACP ${kind} skipped`);
  }
}
