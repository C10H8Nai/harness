import { resolve } from 'node:path';
import { t } from '../../i18n';
import { shortPath } from '../agents/claude';
import { TurnTimers } from '../agents/turnTimers';
import { type Logger, truncate } from '../proc';
import { quotaError } from '../quota';
import type { AgentEvent, AskUser, RunOutcome, TaskTimer, Usage } from '../types';
import { AcpConnection, AcpError } from './connection';
import { AcpForms } from './forms';
import type { Steer, Steered } from './inbox';
import { CHANGING, changedPaths, type PermissionPolicy } from './permission';

/** After a stop, how long the CLI gets to answer the cancelled prompt before its process tree is ended. */
const CANCEL_GRACE_MS = 5000;
/**
 * agy reports a spent quota as an ordinary reply that ends with end_turn, not as an error (1.5.29, seen live):
 * "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 32h18m20s."
 */
const QUOTA_NOTICE = '⚠ Individual quota reached';
/** How often a turn that ended at a refusal is asked to go on with the rest. */
const CARRY_ON = 3;

export interface AcpTurnSpec {
  /** The CLI's name in messages ("agy"). */
  cli: string;
  binary: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Resume this session; a new one otherwise. */
  sessionId?: string;
  /** Without one the session is only opened: `hello` tells what the CLI offers, and no model is called. */
  prompt?: string;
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
  /** Called with `steer` whenever the turn can take more prompts from then on, without it once it can't (P01S04C05). */
  onSteerable?: (steer?: Steer) => void;
  /**
   * The prompt is a command that works without a word (agy's `/compact`): it went through only when the turn ends
   * normally with nothing said. An answer means the CLI took it for a prompt (P01S16C02 D2).
   */
  silent?: boolean;
  /**
   * The timer a tool call sets, if that is what it does: the turn goes on until it is over (P01S31 D8). 'cancels': the
   * call ends one, or some other work in the background.
   */
  timer?: (toolCall: any) => { timer: TaskTimer; description?: string } | 'cancels' | undefined;
  /**
   * For a CLI held to its access (P01S32C02 D8): the mode in which it asks before it acts. The session is put into it
   * before the prompt goes out, and the turn ends when the CLI leaves it or changes something without having asked.
   */
  askMode?: string;
  /** The kinds of tool a CLI held to its access has to ask about first: those that change files, unless told otherwise. */
  mustAsk?: ReadonlySet<string>;
  /** Sent when the CLI held to its access ends its turn at a refusal without a word: the rest is still to be done. */
  carryOn?: string;
  /** Harness's own tools in this turn: allowed, not shown among the CLI's work, and told what became of each call. */
  own?: { has(toolCall: any): boolean; done(toolCall: any): void };
  /**
   * For full access: the mode in which the CLI asks, so that Harness, which allows everything then, has the last word.
   * Qwen Code 0.31.0 opens in a mode where a reviewer of its own turns down what it finds risky, seen live. A CLI
   * without this mode works in the one it opens in; one that has it and doesn't go into it gets no prompt.
   */
  openMode?: string;
  /** Why the turn can't go on, once the CLI has answered `initialize`. Nothing is opened before it has an answer. */
  greeted?: (init: any) => Promise<string | undefined>;
  /** The MCP servers the session is opened with. */
  mcpServers?: () => object[];
  /** Why the prompt must not go out after all, now that the session is open. */
  opened?: (sessionId: string) => string | undefined;
  /** Every permission request, with all that is known of its tool call, and how it was answered. */
  onAsk?: (toolCall: any, allowed: boolean) => void;
}

export interface ConfigOption {
  id: string;
  category?: string;
  currentValue?: string;
  options?: unknown[];
}

/** The values a select option offers; they may come in groups. */
export function optionValues(option: ConfigOption | undefined): string[] {
  return (option?.options ?? []).flatMap((o: any) => (Array.isArray(o?.options) ? o.options : [o])).flatMap((o: any) => (typeof o?.value === 'string' ? [o.value] : []));
}

/** The option for `kind` ("mode", "model"): the CLI may give it another id and say what it is by its category. */
export function optionFor(options: ConfigOption[], kind: string): ConfigOption | undefined {
  return options.find((o) => o.category === kind) ?? options.find((o) => o.id === kind);
}

/** What a CLI said about itself when a session was opened. */
export interface AcpHello {
  version?: string;
  /** It can go on with an earlier session. */
  resumes: boolean;
  models: string[];
}

export interface AcpOutcome extends RunOutcome {
  /** The session's context window from the last `usage_update`. */
  window?: { used: number; size: number };
  hello?: AcpHello;
  /** The CLI wants the user to log in first. */
  login?: boolean;
  /** Harness ended the turn: the CLI changed something without asking, or left the mode in which it asks. */
  broke?: 'unasked' | 'mode';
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
    spec.onSteerable?.();
    // A prompt in flight is cancelled the protocol's way, which ends its tools; otherwise there is nothing to wait for.
    s.closeForms();
    if (prompting && s.sessionId) conn.notify('session/cancel', { sessionId: s.sessionId });
    else conn.kill();
    killTimer = setTimeout(() => conn.kill(), CANCEL_GRACE_MS);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  // The CLI can't be trusted to wind down by itself then: its process tree goes at once.
  s.end = () => conn.kill();
  let hello: AcpHello | undefined;
  try {
    const clientCapabilities = spec.askUser ? { elicitation: { form: {} } } : {};
    const init = await conn.request('initialize', { protocolVersion: 1, clientCapabilities, clientInfo: { name: 'harness', version: '1' } });
    spec.log.info(`${spec.cli}: ACP ${init?.protocolVersion}, ${init?.agentInfo?.name ?? '?'} ${init?.agentInfo?.version ?? ''}`.trim());
    const unfit = await spec.greeted?.(init);
    if (signal.aborted) return s.outcome(true);
    if (unfit) return { ok: false, text: '', sessionId: spec.sessionId, error: unfit, sessionLost: false };
    const caps = init?.agentCapabilities ?? {};
    const where = { cwd: spec.cwd, mcpServers: spec.mcpServers?.() ?? [] };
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
      opened = await conn.request('session/new', where).catch((e) => {
        s.login = e instanceof AcpError && !conn.closed && /auth|log ?in|sign ?in|credential|api.?key/i.test(e.message);
        throw e;
      });
      if (!opened?.sessionId) throw new Error(t().cli.noAnswer(spec.cli));
      s.open(String(opened.sessionId), true);
    }
    const unready = spec.opened?.(s.sessionId!);
    if (unready) throw new Error(unready);
    let options: ConfigOption[] = opened?.configOptions ?? [];
    for (const [configId, value] of spec.config(options)) {
      options = (await conn.request('session/set_config_option', { sessionId: s.sessionId, configId, value }))?.configOptions ?? options;
    }
    const current = (id: string) => options.find((o) => o.id === id)?.currentValue;
    hello = { version: init?.agentInfo?.version, resumes: !!(caps.sessionCapabilities?.resume || caps.loadSession), models: optionValues(optionFor(options, 'model')) };
    // Last before the prompt: nothing set after it can move the CLI out of it.
    if (spec.askMode) {
      options = await enterMode(conn, s, spec.cli, spec.askMode, opened, options);
      s.heldMode = spec.askMode;
    } else if (spec.openMode && hasMode(spec.openMode, opened, options)) options = await enterMode(conn, s, spec.cli, spec.openMode, opened, options);
    const model = [current('model'), current('thought_level')].filter(Boolean).join('-');
    if (signal.aborted) return s.outcome(true);
    const { prompt: first } = spec;
    if (first === undefined) return { ok: true, text: '', sessionId: s.sessionId, hello };

    if (spec.askUser && init?.protocolVersion === 1) s.forms = new AcpForms(spec.askUser);
    prompting = true;
    await new Promise<void>((done) => {
      let open = 0;
      const send = (text: string, settled?: (how: Steered) => void) => {
        const prompt = s.sent(settled);
        open++;
        const answered = (reply: any, error?: AcpError) => {
          s.answered(prompt, reply, error, --open > 0);
          // Steering answers the earlier prompt with end_turn while the turn goes on (D6): only the last reply ends it.
          if (open) return;
          const rest = signal.aborted ? undefined : s.carriesOn();
          if (rest) return send(rest);
          spec.onSteerable?.();
          done();
        };
        // A CLI that is gone rejects the prompt at once, which still ends the turn.
        conn.call('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text }] }, answered, (e) => answered(undefined, e));
      };
      // Not yet: a prompt sent before the model began is read together with the first one, or not, and nothing tells
      // which. While a form waits for its answer, agy refuses more prompts (1.5.32, seen live).
      s.steerable = (on) => spec.onSteerable?.(on && open && !signal.aborted ? send : undefined);
      send(first);
      // The session ID first, as before: whoever listens keeps it before anything else of the turn.
      s.begin();
      if (model) onEvent({ kind: 'model', model });
    });
    prompting = false;
    return { ...s.outcome(signal.aborted), hello };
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

/** Whether the CLI says it has this mode, by its options or by its modes. */
function hasMode(mode: string, opened: any, options: ConfigOption[]): boolean {
  return optionValues(optionFor(options, 'mode')).includes(mode) || !!opened?.modes?.availableModes?.some((m: any) => m?.id === mode);
}

/**
 * Puts the session into the mode in which the CLI asks first. A CLI that reports no modes, doesn't have this one or
 * won't take it gets no prompt. It answers the setting with its options, or accepts it and reports any other mode as an update.
 */
async function enterMode(conn: AcpConnection, s: TurnState, cli: string, mode: string, opened: any, options: ConfigOption[]): Promise<ConfigOption[]> {
  const { sessionId } = s;
  const option = optionFor(options, 'mode');
  s.mode = undefined;
  if (optionValues(option).includes(mode)) {
    options = (await conn.request('session/set_config_option', { sessionId, configId: option!.id, value: mode }))?.configOptions ?? options;
    s.mode = optionFor(options, 'mode')?.currentValue ?? s.mode;
  } else if (hasMode(mode, opened, options)) {
    await conn.request('session/set_mode', { sessionId, modeId: mode });
    s.mode ??= mode;
  } else throw new Error(t().cli.noAskMode(cli, mode));
  if (s.mode !== mode) throw new Error(t().cli.wrongMode(cli, mode, s.mode ?? '?'));
  return options;
}

/**
 * The commands the CLI announces for a session opened in `cwd` only to read them (P01S16C02 D1): no prompt, closed
 * at once. Undefined when none came in time.
 */
export async function readAcpCommands(o: { binary: string; args: string[]; cwd: string; log: Logger; timeoutMs: number }): Promise<{ name: string; description: string }[] | undefined> {
  let found!: (list: { name: string; description: string }[] | undefined) => void;
  const listed = new Promise<{ name: string; description: string }[] | undefined>((r) => (found = r));
  const conn = new AcpConnection(o.binary, o.args, { cwd: o.cwd, log: o.log }, {
    request: (method) => {
      throw new AcpError(method, -32601, `Method not found: ${method}`);
    },
    notification: (method, params) => {
      const u = params?.update;
      if (method !== 'session/update' || u?.sessionUpdate !== 'available_commands_update' || !Array.isArray(u.availableCommands)) return;
      found(u.availableCommands.filter((c: any) => typeof c?.name === 'string' && c.name).map((c: any) => ({ name: c.name, description: typeof c.description === 'string' ? c.description : '' })));
    },
  });
  // The time limit covers starting up too: closing the CLI fails whatever request still waits.
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    found(undefined);
    void conn.close();
  }, o.timeoutMs);
  void conn.exited.then(() => found(undefined));
  try {
    await conn.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'harness', version: '1' } });
    const opened = await conn.request('session/new', { cwd: o.cwd, mcpServers: [] });
    const list = await listed;
    if (opened?.sessionId) await conn.request('session/close', { sessionId: opened.sessionId }).catch(() => undefined);
    return list;
  } catch (e) {
    if (late) return undefined;
    throw e;
  } finally {
    clearTimeout(timer);
    await conn.close();
  }
}

/** Whether this text may still be, or already is, the start of agy's quota notice. */
function mayBeQuota(text: string): boolean {
  const s = text.trimStart();
  return QUOTA_NOTICE.startsWith(s) || s.startsWith(QUOTA_NOTICE);
}

/** A prompt of the turn. `settled` hears what became of one sent while the CLI worked; `read`: the CLI took it in. */
interface Prompt {
  settled?: (how: Steered) => void;
  read?: boolean;
}

/** The turn's events and result, fed by the connection's requests and notifications. */
class TurnState {
  sessionId?: string;
  failure?: unknown;
  steerable: (on: boolean) => void = () => {};
  private replies: any[] = [];
  /** The prompts in the order sent, without those the CLI refused. */
  private readonly prompts: Prompt[] = [];
  private begun = false;
  /**
   * No model call is in progress: `usage_update` ended one and nothing came since. A call in progress when the CLI took
   * a prompt in still talks to its end without knowing it (agy 1.5.32, seen live), so the run is cut only after it.
   */
  private callOver = false;
  private fresh = false;
  private text = '';
  /** Whether the agent itself said anything: Harness's own notices don't make an answer. */
  private said = false;
  /** A CLI held to its access was refused something and has said nothing since. */
  private refused = false;
  private carried = 0;
  /** The start of a reply while it still reads like the quota notice: held back until it either is one or isn't. */
  private held?: string;
  private toolsSinceText = false;
  private lastMessage?: string;
  private readonly tools = new Map<string, boolean>();
  /** All the CLI said about each tool call: a permission request may name the call only (P01S32C02 D8). */
  private readonly calls = new Map<string, any>();
  /** The calls it asked about. */
  private readonly asked = new Set<string>();
  /** The mode the CLI last reported, and the one it must stay in once the prompt is out. */
  mode?: string;
  heldMode?: string;
  /** Ends the CLI now. */
  end: () => void = () => {};
  login = false;
  /** Why Harness ended the turn itself: that is what the reply says, not how the CLI went. */
  private broke?: { why: string; how: 'unasked' | 'mode' };
  private readonly unknown = new Set<string>();
  private window?: { used: number; size: number };
  private readonly timers: TurnTimers;
  /** The model just asked to cancel a timer: that one ends as if it had gone off, before or after the call that did it. */
  private cancelling = false;

  constructor(
    private readonly spec: AcpTurnSpec,
    private readonly emit: (e: AgentEvent) => void,
  ) {
    this.timers = new TurnTimers(emit, 'works');
  }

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

  sent(settled?: (how: Steered) => void): Prompt {
    const prompt: Prompt = { settled };
    this.prompts.push(prompt);
    return prompt;
  }

  /** A prompt has its reply. `more`: others are still open, so the turn goes on. */
  answered(prompt: Prompt, reply: any, error: AcpError | undefined, more: boolean): void {
    const at = this.prompts.indexOf(prompt);
    if (error && more && prompt.settled && !prompt.read && error.code !== -32000) {
      // Refused, not read: the work it was meant for goes on as if it had not been sent.
      this.spec.log.info(`${this.spec.cli}: prompt refused mid-turn (${truncate(error.message, 120)})`);
      this.prompts.splice(at, 1);
      return prompt.settled('missed');
    }
    // The last prompt decides how the turn ended.
    this.failure = error;
    if (error) return;
    this.replies.push(reply ?? {});
    // After a stop the next one may be in the conversation without having been acted on.
    if (reply?.stopReason === 'cancelled') return;
    for (const p of this.prompts.slice(0, at + 2)) {
      if (!p.read) p.settled?.('confirmed');
      p.read = true;
    }
    // Taken in, the next prompt is what the model works on. One refused leaves it waiting for its timers.
    if (more) this.works();
    // While a tool runs, the next call begins with the prompt too.
    if (this.callOver || [...this.tools.values()].includes(false)) this.cut();
  }

  /** What to send when the turn has ended at a refusal: agy 1.6.4 stops there with work left, seen live. */
  carriesOn(): string | undefined {
    if (!this.refused || this.failure || this.broke || this.held !== undefined || this.replies.at(-1)?.stopReason !== 'end_turn') return undefined;
    return this.carried++ < CARRY_ON ? this.spec.carryOn : undefined;
  }

  /** What the run writes from here on follows the prompts it has taken in. */
  private cut(): void {
    for (const p of this.prompts) if (p.read) this.settle(p, 'adopted');
  }

  /** The model says or thinks something. */
  private speaks(): void {
    this.works(true);
    if (this.callOver) this.cut();
    this.callOver = false;
  }

  /**
   * The model works again. `alone`: nothing told it to that we heard of. While it waited, that was a repeating job: agy
   * reports only the last time one goes off.
   */
  private works(alone = false): void {
    this.cancelling = false;
    if (this.timers.works(alone)) this.woken();
  }

  private woken(): void {
    this.flush();
    this.emit({ kind: 'wake', at: Date.now() });
    // What the agent says next starts a new paragraph.
    this.toolsSinceText = true;
  }

  /** The model has begun to work on the prompt, which a quota notice is not: the turn can take more. */
  private begins(): void {
    if (this.begun) return;
    this.begun = true;
    this.offer();
  }

  private offer(): void {
    this.steerable(this.begun && !this.forms?.waiting);
  }

  private settle(prompt: Prompt, how: Steered): void {
    const { settled } = prompt;
    delete prompt.settled;
    settled?.(how);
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
        const answer = this.forms.open(id, params);
        this.offer();
        return answer;
      } catch (e) {
        this.notice(t().question.geminiForm);
        throw e;
      }
    }
    if (method !== 'session/request_permission') throw new AcpError(method, -32601, `Method not found: ${method}`);
    const tc = this.known(params?.toolCall ?? {});
    const d = this.broke ? { allow: false as const, what: this.broke.why } : this.spec.own?.has(tc) ? { allow: true as const } : this.spec.policy(tc, this.spec.cwd);
    const call = String(tc.toolCallId ?? '');
    this.asked.add(call);
    const same = this.tools.has(call) ? undefined : this.underWay(tc);
    if (same) this.asked.add(same);
    this.spec.onAsk?.(tc, d.allow);
    const kinds: { optionId: string; kind?: string }[] = params?.options ?? [];
    // Never "always": every request is judged on its own.
    const pick = d.allow ? kinds.find((o) => o.kind === 'allow_once') : (kinds.find((o) => o.kind === 'reject_once') ?? kinds.find((o) => /reject/.test(o.kind ?? '')));
    // Shown where it happened (D8), so a refusal stays visible even when the agent goes on talking.
    if (!d.allow) {
      this.notice(t().cli.blocked(d.what));
      this.refused = !!this.spec.askMode;
    }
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
        this.speaks();
        if (u.content?.type === 'text' && typeof u.content.text === 'string') this.addText(u.content.text, u.messageId);
        return;
      case 'tool_call':
      case 'tool_call_update':
        return this.tool(u);
      case 'usage_update':
        // A call that said nothing is known only by its end.
        this.works(true);
        if (![...this.tools].some(([id, over]) => !over && !this.timers.has(id))) this.timers.waits();
        this.callOver = true;
        if (typeof u.used === 'number' && typeof u.size === 'number') this.window = { used: u.used, size: u.size };
        return;
      case 'agent_thought_chunk':
        this.speaks();
        return this.begins();
      case 'current_mode_update':
        return this.inMode(u.currentModeId);
      case 'config_option_update':
        return this.inMode(Array.isArray(u.configOptions) ? optionFor(u.configOptions, 'mode')?.currentValue : undefined);
      // Not shown, as in print mode: thoughts, the echo of our prompt, commands, plans, titles.
      case 'user_message_chunk':
      case 'available_commands_update':
      case 'plan':
      case 'session_info_update':
        return;
      default:
        return this.skip(String(u.sessionUpdate));
    }
  }

  /** The CLI is in `mode` now. Out of the one it is held to, it may act without asking. */
  private inMode(mode: unknown): void {
    if (typeof mode !== 'string') return;
    this.mode = mode;
    if (this.heldMode && mode !== this.heldMode) this.break('mode', t().cli.leftMode(this.spec.cli, mode));
  }

  private break(how: 'unasked' | 'mode', why: string): void {
    if (this.broke) return;
    this.broke = { why, how };
    this.spec.log.info(`${this.spec.cli}: ended by Harness: ${why}`);
    this.end();
  }

  /**
   * The call under way that a request under an id of its own is about: the one that changes the same files. It never
   * speaks for a call that begins later.
   */
  private underWay(tc: any): string | undefined {
    const files = (call: any) => changedPaths(call).map((p) => resolve(this.spec.cwd, p));
    const named = new Set(files(tc));
    for (const [open, over] of this.tools) {
      const paths = over || this.asked.has(open) ? [] : files(this.calls.get(open));
      if (paths.length && paths.every((p) => named.has(p))) return open;
    }
    return undefined;
  }

  /** The call with everything said about it so far; a field left out or empty takes nothing back. */
  private known(u: any): any {
    const id = String(u?.toolCallId ?? '');
    const said = Object.fromEntries(Object.entries(u ?? {}).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && !v.length)));
    const all = { ...(id && this.calls.get(id)), ...said };
    if (id) this.calls.set(id, all);
    return all;
  }

  outcome(aborted: boolean): AcpOutcome {
    const held = this.held?.trimStart();
    const quota = held?.startsWith(QUOTA_NOTICE) && quotaError(held) ? held.slice(1).trim() : undefined;
    if (!quota) this.flush();
    for (const p of this.prompts) this.settle(p, p.read ? 'adopted' : 'unconfirmed');
    const text = this.text.trim();
    // Once the session is open, a failure is about this turn (a model, a limit), never a reason to drop the session.
    const base = { text, sessionId: this.sessionId ?? this.spec.sessionId, usage: this.usage(), window: this.window, sessionLost: this.sessionId ? false : undefined };
    if (aborted) return { ...base, ok: false, error: t().cli.stopped };
    if (this.broke) return { ...base, ok: false, error: this.broke.why, broke: this.broke.how };
    if (this.login) return { ...base, ok: false, error: t().cli.login(this.spec.cli), login: true };
    if (quota) return { ...base, ok: false, error: quota };
    if (this.failure) return { ...base, ok: false, error: this.failureText() };
    const stop = this.replies.at(-1)?.stopReason;
    if (this.spec.silent) return stop === 'end_turn' && !this.said ? { ...base, ok: true } : { ...base, ok: false, error: stop === 'cancelled' ? t().cli.stopped : t().cli.noAnswer(this.spec.cli) };
    // A cut-off answer keeps its text but is not a finished one to hand on.
    if (stop === 'max_tokens') return { ...base, ok: false, error: t().cli.maxTokens(this.spec.cli) };
    if (stop === 'max_turn_requests') return { ...base, ok: false, error: t().cli.maxTurns(this.spec.cli) };
    // Qwen Code 0.31.0 ends its turn at a refusal without another word, seen live: what it said before is no answer.
    if (this.refused) return { ...base, ok: false, error: t().cli.quitAtRefusal(this.spec.cli) };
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
    if (delta.trim()) this.refused = false;
    if (messageId) this.lastMessage = messageId;
    this.emit({ kind: 'text', delta, newBlock });
    this.begins();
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
    const call = this.known(u);
    // Done without a word to Harness: this can't undo it, only keep the CLI from going on (P01S32C02 D8).
    if (this.heldMode && u.status === 'completed' && !this.tools.get(id) && (this.spec.mustAsk ?? CHANGING).has(call.kind) && !this.asked.has(id) && !this.spec.policy(call, this.spec.cwd).allow) {
      this.break('unasked', t().cli.unasked(this.spec.cli, truncate(String(call.title || call.kind), 120)));
    }
    const own = this.spec.own?.has(call);
    if (!this.tools.has(id)) {
      this.tools.set(id, false);
      this.toolsSinceText = true;
      this.works();
      const set = this.spec.timer?.(u);
      if (set === 'cancels') this.cancelling = true;
      if (typeof set === 'object') {
        // Set, the tool has done its part: what goes on is the timer.
        this.emit({ kind: 'tool', id, name: String(u.name ?? u.kind), detail: set.description });
        this.emit({ kind: 'tool_done', id, ok: true });
        this.timers.set(id, set.timer, set.description);
      } else if (!own) this.emit({ kind: 'tool', id, name: String(u.kind ?? 'tool'), detail: this.describe(u) });
      // The call that asked for this tool is over, and the next one begins with the prompts taken in.
      this.cut();
      this.callOver = false;
      this.begins();
    }
    if ((u.status === 'completed' || u.status === 'failed') && !this.tools.get(id)) {
      this.tools.set(id, true);
      const delivered = this.forms?.end(id, u.status);
      if (delivered !== undefined) this.offer();
      const ok = u.status === 'completed';
      if (this.timers.has(id)) {
        const woke = ok && !this.cancelling && this.timers.due(id);
        this.timers.end(id, woke ? 'completed' : ok ? 'stopped' : 'failed');
        if (woke) this.woken();
        if (!ok) this.emit({ kind: 'tool_done', id, ok });
        this.works();
      } else {
        if (own) this.spec.own!.done(call);
        else this.emit({ kind: 'tool_done', id, ok: ok || !!delivered });
        // The call that cancels a timer may be over before the timer is.
        if (!this.cancelling) this.works();
      }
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
    // Cached reads are part of the input. Thoughts are already in outputTokens, as ACP defines them: agy 1.6.1 reported
    // 3058 input, 11991 cached reads, 29 output with 27 of them thoughts, and a total of 15078.
    const sum = (k: string) => counted.reduce((n, r) => n + (Number(r.usage[k]) || 0), 0);
    return { input: sum('inputTokens') + sum('cachedReadTokens'), output: sum('outputTokens'), cached: sum('cachedReadTokens') };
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
