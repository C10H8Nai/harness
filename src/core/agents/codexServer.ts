import { trackChild } from '../processTracking';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { formatDuration, t } from '../../i18n';
import { inboxText, type AgentEvent, type Autonomy, type InboxText, type RunInbox, type RunOutcome, type RunRequest, type SteerResult, type TurnParts, type Usage } from '../types';
import { turnText } from '../prompts/assemble';
import { type Logger, launcher, nullLogger, truncate, tryParseJson, whenGone } from '../proc';
import { shortPath } from './claude';
import { acceptsQuestions } from '../questions';
import { CodexQuestions } from './codexQuestions';
import { fastshLabel, shellLabel, type ToolLabel } from './commandLabel';
import { basicNames, memberName } from './memberTools';
import { TurnTimers } from './turnTimers';

/** An error reply from the app server, or (code `GONE`) no reply: the server went away, was closed or kept silent. */
export class CodexRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly sent = true,
  ) {
    super(message);
  }
}

/** What a run listens to on its thread: the thread's notifications, and the server going away. */
export interface ThreadListener {
  notification(method: string, params: any): void;
  /** `diagnostic`: the server's last stderr lines, if any; `exit`: how it ended. */
  lost(diagnostic: string, exit: string): void;
}

const GONE = -32000;

/**
 * How the server says a thread to resume doesn't exist (codex 0.170.0: an unknown ID, and one that isn't an ID). Any
 * other refusal, a locked database say, leaves the thread to resume later.
 */
const THREAD_GONE = /no rollout found|invalid session id/i;

/** How long a stopped turn may take to report itself interrupted before the run lets go of it. */
const STOP_GRACE_MS = 5000;

/**
 * One `codex app-server` (JSON-RPC 2.0 over stdio, one message per line), shared by the Codex runs in flight: replies
 * pair with requests by ID and notifications go to the thread they name. The first run starts it and the last one to
 * finish closes it, so one tab stopping never ends another tab's turn.
 */
export class CodexServer {
  private child?: ChildProcess;
  private readonly cards = new Map<string, CodexQuestions>();
  private ready?: Promise<void>;
  private users = 0;
  /** Runs among the users whose stop the server hasn't confirmed. */
  private unconfirmed = 0;
  private seq = 0;
  private stderr = '';
  private readonly pending = new Map<number, { method: string; resolve: (v: any) => void; reject: (e: Error) => void }>();
  private readonly threads = new Map<string, Set<ThreadListener>>();

  constructor(
    private readonly binary: () => Promise<string>,
    readonly log: Logger = nullLogger,
  ) {}

  // Sharing the endpoint keeps the same registration valid on a live thread/resume.
  questions(names = basicNames): CodexQuestions {
    // Concurrent threads with different capabilities must not share a tools/list.
    const key = names.join(',');
    if (!this.cards.has(key)) this.cards.set(key, new CodexQuestions(names));
    return this.cards.get(key)!;
  }

  private closeQuestions(): void {
    for (const c of this.cards.values()) c.close();
    this.cards.clear();
  }

  /** Joins the shared server, starting and initializing one when no run has it open. Released even if it fails. */
  async acquire(): Promise<void> {
    this.users++;
    await (this.ready ??= this.start());
  }

  /** Leaves the server (`unconfirmed`: after a stop it never confirmed); the last run out closes it. */
  release(unconfirmed = false): void {
    this.users = Math.max(0, this.users - 1);
    if (unconfirmed) this.unconfirmed = Math.max(0, this.unconfirmed - 1);
    if (this.users === 0) this.shutdown();
    else this.endIfOnlyUnconfirmed();
  }

  /**
   * A run's stop went unconfirmed. Its turn may still be working, and only ending the server ends it for sure, so
   * that waits until no other run needs the server; the run keeps waiting till then, so nothing shows it stopped early.
   * True when it has to wait.
   */
  stopUnconfirmed(): boolean {
    this.unconfirmed++;
    if (this.endIfOnlyUnconfirmed()) return false;
    this.log.info('codex app-server: a stop went unconfirmed; the server ends once no other run needs it');
    return true;
  }

  private endIfOnlyUnconfirmed(): boolean {
    if (this.users === 0 || this.users > this.unconfirmed) return false;
    this.log.info('codex app-server: a stop went unconfirmed and no other run needs the server; ending it');
    this.shutdown(0);
    return true;
  }

  /** Ends the server and whatever it still runs, whoever uses it (the extension is going away). */
  dispose(): void {
    this.users = 0;
    this.unconfirmed = 0;
    this.shutdown(0);
  }

  /** The process now serving runs, for tests and diagnostics. */
  get pid(): number | undefined {
    return this.child?.exitCode === null ? this.child.pid : undefined;
  }

  listen(threadId: string, listener: ThreadListener): () => void {
    let set = this.threads.get(threadId);
    if (!set) this.threads.set(threadId, (set = new Set()));
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (!set!.size && this.threads.get(threadId) === set) this.threads.delete(threadId);
    };
  }

  request<T = any>(method: string, params: unknown, timeoutMs?: number, cancel?: AbortSignal): Promise<T> {
    const child = this.child;
    if (!child || child.exitCode !== null || !child.stdin?.writable) return Promise.reject(new CodexRpcError(method, GONE, this.lostText(child?.exitCode ?? null), false));
    trackChild(child);
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const expire = () => this.settle(id, new CodexRpcError(method, GONE, t().cli.noReply('codex app-server', method)));
      const timer = timeoutMs ? setTimeout(expire, timeoutMs) : undefined;
      cancel?.addEventListener('abort', expire, { once: true });
      const clear = () => {
        clearTimeout(timer);
        cancel?.removeEventListener('abort', expire);
      };
      this.pending.set(id, {
        method,
        resolve: (v) => (clear(), resolve(v)),
        reject: (e) => (clear(), reject(e)),
      });
      this.send(child, { jsonrpc: '2.0', id, method, params });
    });
  }

  private async start(): Promise<void> {
    const cmd = await this.binary();
    this.log.info(`$ ${cmd} app-server`);
    this.stderr = '';
    // npm's .cmd shims can't be spawned directly on Windows: start the script they run with node instead.
    const start = launcher(cmd);
    const child = spawn(start.file, [...start.args, 'app-server'], {
      cwd: homedir(),
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Its own process group, so ending it ends the commands its turns started too.
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    this.child = child;
    const gone = (code: number | null, extra = '') => {
      if (this.child !== child) return;
      this.stderr += extra;
      if (this.stderr.trim()) this.log.info(`[codex app-server stderr] ${this.stderr.trim().slice(-2000)}`);
      const reason = this.lostText(code);
      this.closeQuestions();
      const diagnostic = this.tail();
      this.child = undefined;
      this.ready = undefined;
      for (const id of [...this.pending.keys()]) this.settle(id, new CodexRpcError(this.pending.get(id)!.method, GONE, reason));
      for (const set of [...this.threads.values()]) for (const l of [...set]) l.lost(diagnostic, t().cli.exited('codex', code));
    };
    child.on('error', (err) => gone(null, `\n${err.message}`));
    whenGone(child, gone);
    child.stderr!.on('data', (d: Buffer) => {
      if (this.child === child) this.stderr = (this.stderr + d.toString()).slice(-20_000);
    });
    child.stdin!.on('error', () => {});
    createInterface({ input: child.stdout! }).on('line', (line) => {
      if (!line.trim() || this.child !== child) return;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        this.log.info(`codex app-server: not JSON: ${line.slice(0, 200)}`);
        return;
      }
      this.dispatch(child, msg);
    });
    await this.request('initialize', { clientInfo: { name: 'harness', version: '0.1.0' } }, 30_000);
    this.send(child, { jsonrpc: '2.0', method: 'initialized' });
  }

  /** Closes stdin (the server quits on EOF) and ends the process tree if it lingers. */
  private shutdown(graceMs = 3000): void {
    this.closeQuestions();
    const child = this.child;
    this.child = undefined;
    this.ready = undefined;
    for (const id of [...this.pending.keys()]) this.settle(id, new CodexRpcError(this.pending.get(id)!.method, GONE, t().cli.stopped));
    for (const set of [...this.threads.values()]) for (const l of [...set]) l.lost('', t().cli.stopped);
    if (!child || child.exitCode !== null || child.pid === undefined) return;
    child.stdin!.end();
    const kill = () => {
      if (child.exitCode !== null) return;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid!, 'SIGKILL');
        // Windows has no process groups to signal and child.kill ends node alone: taskkill ends the tree.
        else spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill());
      } catch {
        /* already gone */
      }
    };
    if (graceMs) setTimeout(kill, graceMs).unref();
    else kill();
  }

  private settle(id: number, error: Error): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    p.reject(error);
  }

  private send(child: ChildProcess, packet: object): void {
    child.stdin!.write(`${JSON.stringify(packet)}\n`);
  }

  private dispatch(child: ChildProcess, msg: any): void {
    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new CodexRpcError(p.method, msg.error.code ?? -32603, String(msg.error.message ?? 'error')));
      else p.resolve(msg.result);
      return;
    }
    if (!msg.method) return;
    if (msg.id !== undefined && msg.id !== null) {
      // Harness runs every turn with approval "never", so a request here is unexpected: refuse it rather than let a
      // command or an edit through unseen.
      const approval = /requestApproval$/.test(msg.method);
      this.log.info(`codex app-server asked ${msg.method}; ${approval ? 'declined' : 'refused'}`);
      this.send(child, approval ? { jsonrpc: '2.0', id: msg.id, result: { decision: 'decline' } } : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported by Harness' } });
      return;
    }
    const threadId = msg.params?.threadId;
    if (typeof threadId !== 'string') return;
    for (const l of [...(this.threads.get(threadId) ?? [])]) {
      try {
        l.notification(msg.method, msg.params);
      } catch (e) {
        this.log.error(`codex app-server: ${msg.method} handler failed: ${String(e)}`);
      }
    }
  }

  private lostText(code: number | null): string {
    return this.tail() || t().cli.exited('codex', code);
  }

  private tail(): string {
    return this.stderr
      .trim()
      .split('\n')
      .filter((l) => l.trim())
      .slice(-3)
      .join('\n');
  }
}

// Codex 0.177.3 also uses -32600 for ambiguous errors. Only explicit refusals are safe to replay.
const STEER_REFUSED = /^(?:no active turn to steer\b|expected active turn id\b|cannot steer a (?:review|compact) turn\b|thread not found:|Invalid request:|Input exceeds the maximum length\b)/i;

interface Steer {
  text: InboxText;
  taken?: (late: boolean) => void;
  claim?: () => boolean;
  resolve: (result: SteerResult) => void;
}

/** One per run, never shared across tabs. Pair a successful RPC with the user item at the read boundary. */
class CodexInbox {
  private readonly queue: Steer[] = [];
  private readonly deadline = new AbortController();
  private active?: { threadId: string; turnId: string };
  private current?: Steer & { clientId: string; result?: SteerResult; after?: AgentEvent[] };
  private closed = false;
  private drained?: () => void;

  constructor(
    private readonly server: CodexServer,
    private readonly box: RunInbox,
    private readonly signal: AbortSignal,
    private readonly emit: (e: AgentEvent) => void,
  ) {
    box.write = (text, taken, claim) => new Promise<SteerResult>((resolve) => {
      if (this.closed || signal.aborted) return resolve('missed');
      this.queue.push({ text, taken, claim, resolve });
      this.pump();
    });
  }

  start(threadId: string, turnId: string): void {
    this.active = { threadId, turnId };
    this.pump();
  }

  private pump(): void {
    if (!this.active || this.current || this.closed || this.signal.aborted) return;
    const next = this.queue.shift();
    if (!next) return;
    if (next.claim?.() === false) {
      next.resolve('missed');
      return this.pump();
    }
    const { threadId, turnId } = this.active;
    const clientId = randomUUID();
    this.current = { ...next, clientId };
    this.server.request('turn/steer', {
      threadId, expectedTurnId: turnId, clientUserMessageId: clientId,
      input: [{ type: 'text', text: inboxText(next.text), text_elements: [] }],
    }, undefined, this.deadline.signal).then(
      (reply) => this.replied(reply?.turnId === turnId ? 'adopted' : 'unconfirmed'),
      (e) => this.replied(e instanceof CodexRpcError && (!e.sent || (e.code !== GONE && STEER_REFUSED.test(e.message))) ? 'missed' : 'unconfirmed'),
    );
  }

  /** readline may deliver the echo and subsequent deltas before the RPC's promise callback runs. */
  read(clientId: string): void {
    const current = this.current;
    if (!current || current.clientId !== clientId || current.after || current.result === 'unconfirmed') return;
    current.after = [];
    this.settle();
  }

  output(event: AgentEvent): void {
    const after = this.current?.after;
    if (after) after.push(event);
    else this.emit(event);
  }

  private replied(result: SteerResult): void {
    this.current!.result = result;
    this.settle();
  }

  private settle(): void {
    const current = this.current;
    if (!current?.result) return;
    if (!this.closed && current.result === 'adopted' && !current.after) return;
    if (!this.closed && current.result === 'unconfirmed') {
      // Keep the card locked until the run ends, without blocking output on an ambiguous reply.
      const after = current.after;
      delete current.after;
      for (const event of after ?? []) this.emit(event);
      return;
    }
    this.current = undefined;
    if (current.result === 'adopted') current.taken?.(false);
    for (const event of current.after ?? []) this.emit(event);
    current.resolve(current.result);
    this.drained?.();
    this.pump();
  }

  /** No new writes once the turn ends. A refusal can arrive just after turn/completed. */
  close(): void {
    this.closed = true;
    delete this.box.write;
  }

  async finish(): Promise<void> {
    this.close();
    for (const pending of this.queue.splice(0)) pending.resolve('missed');
    this.settle();
    if (!this.current) return;
    const timer = setTimeout(() => this.deadline.abort(), 2000);
    await new Promise<void>((resolve) => (this.drained = resolve));
    clearTimeout(timer);
  }
}

/** The sandbox a Harness autonomy level runs with: the same as `codex exec` was given. */
export function sandboxFor(autonomy: Autonomy): { mode: string; policy: object } {
  if (autonomy === 'readonly') return { mode: 'read-only', policy: { type: 'readOnly', networkAccess: false } };
  if (autonomy === 'auto') {
    return { mode: 'workspace-write', policy: { type: 'workspaceWrite', writableRoots: [], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false } };
  }
  return { mode: 'danger-full-access', policy: { type: 'dangerFullAccess' } };
}

export const OWN_UNREAD = 'codex: config/read failed; the thread gets the team\'s rules without the user\'s own developer_instructions';

/**
 * `developerInstructions` for a thread: Codex keeps them apart from the messages and puts them back when it compacts.
 * The field replaces the user's own `developer_instructions`, so those go along (`read`: what `config/read` returned).
 */
export function withOwnInstructions(read: any, systemPrompt: string | undefined): { developerInstructions?: string } {
  const own = read?.config?.developer_instructions;
  return systemPrompt ? { developerInstructions: typeof own === 'string' && own.trim() ? `${own}\n\n${systemPrompt}` : systemPrompt } : {};
}

/**
 * Leaves FastSH out of a thread that can't use it (`read`: what `config/read` returned). It runs outside Codex's sandbox,
 * so short of full access Codex refuses its calls, yet goes on listing it: a small model told to prefer it gives up there
 * instead of using Codex's own shell. It stays when the user approved it, or one of its tools, beforehand. Codex rejects
 * an override for a server its config doesn't have.
 */
export function withoutRefusedShell(read: any, autonomy: Autonomy): Record<string, unknown> | undefined {
  const fastsh = read?.config?.mcp_servers?.fastsh;
  if (autonomy === 'full' || !fastsh) return undefined;
  const modes = [fastsh.default_tools_approval_mode, ...Object.values<any>(fastsh.tools ?? {}).map((tool) => tool?.approval_mode)];
  return modes.includes('approve') ? undefined : { 'mcp_servers.fastsh.enabled': false };
}

/**
 * One turn on the app server: resumes the request's thread (or starts one), starts a turn with this request's model,
 * effort, folder, sandbox and schema, and turns the thread's notifications into Harness events until the turn ends.
 * Approval is always "never", as with `codex exec`: tools cannot escalate their permissions. Only the private question tool accepts input.
 */
export async function runCodexTurn(server: CodexServer, req: RunRequest, autonomy: Autonomy, message: TurnParts | string, onEvent: (e: AgentEvent) => void, signal: AbortSignal): Promise<RunOutcome> {
  if (signal.aborted) return { ok: false, text: '', sessionId: req.sessionId, error: t().cli.stopped, sessionLost: false };
  const inbox = req.inbox && !req.ephemeral ? new CodexInbox(server, req.inbox, signal, onEvent) : undefined;
  const ask = acceptsQuestions(req) ? req.askUser : undefined;
  const turn = new CodexTurn(req.cwd, inbox ? (event) => inbox.output(event) : onEvent, inbox, ask, req.memberTool,
    () => onEvent({ kind: 'session', id: threadId! }), req.memberTools);
  let ready: ((ok: boolean) => void) | undefined;
  if (req.memberTool && req.inbox) req.inbox.memberReady = new Promise<boolean>((resolve) => { ready = resolve; });
  let threadId = req.sessionId;
  let unlisten = () => {};
  let interrupted = false;
  let unconfirmed = false;
  let attempted = false;
  // Only this run's own turn, once it has an ID; a stop before that reaches it when the ID comes.
  const interrupt = () => {
    if (interrupted || !threadId || !turn.turnId) return;
    interrupted = true;
    server.request('turn/interrupt', { threadId, turnId: turn.turnId }).catch(() => {});
  };
  const onAbort = () => {
    turn.stopping = true;
    turn.closeForms();
    interrupt();
    setTimeout(() => {
      if (turn.over || unconfirmed) return;
      unconfirmed = true;
      if (server.stopUnconfirmed()) onEvent({ kind: 'stopping', message: t().cli.stopShared });
    }, STOP_GRACE_MS).unref();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await server.acquire();
  } catch (e) {
    ready?.(false);
    signal.removeEventListener('abort', onAbort);
    turn.over = true;
    await inbox?.finish();
    server.release(unconfirmed);
    return turn.stopping ? turn.outcome(threadId) : { ok: false, ...(req.once && { unsent: true as const }), text: '', sessionId: threadId, error: String((e as Error).message ?? e), sessionLost: false };
  }
  try {
    const sandbox = sandboxFor(autonomy);
    let config: Record<string, unknown> | undefined;
    if (ask) {
      const cards = server.questions(req.memberTools);
      try {
        config = await cards.config(!!req.memberTool);
        turn.cards = cards;
      } catch {
        if (req.answering) throw new Error(t().question.codexUnavailable);
        onEvent({ kind: 'text', delta: t().question.codexUnavailable, newBlock: true });
      }
      if (signal.aborted) return turn.outcome(threadId);
    }
    ready?.(!!turn.cards);
    if (ready && turn.cards && req.inbox) delete req.inbox.memberReady;
    ready = undefined;
    const own = (req.systemPrompt || autonomy !== 'full') && await server.request('config/read', { cwd: req.cwd }).catch((e) => server.log.error(`${OWN_UNREAD}: ${e}`));
    const hidden = withoutRefusedShell(own, autonomy);
    if (hidden) config = { ...config, ...hidden };
    const thread = { model: req.model ?? null, cwd: req.cwd, approvalPolicy: 'never', sandbox: sandbox.mode, config, ...withOwnInstructions(own, req.systemPrompt) };
    if (threadId) {
      // Listen first: a resumed thread reports its running token count, which this turn's usage counts from.
      unlisten = server.listen(threadId, turn);
      try {
        await server.request('thread/resume', { threadId, ...thread, excludeTurns: true });
      } catch (e) {
        // Only the server saying the thread doesn't exist lets the orchestrator start a new one; anything else (a
        // locked database, the server dying, a stop) keeps it, with the reason shown.
        if (e instanceof CodexRpcError && e.code !== GONE && THREAD_GONE.test(e.message)) turn.lostThread = true;
        throw e;
      }
    } else {
      const started = await server.request('thread/start', { ...thread, ...(req.ephemeral && { ephemeral: true }) });
      threadId = String(started.thread.id);
      unlisten = server.listen(threadId, turn);
    }
    if (signal.aborted) return turn.outcome(threadId);
    // Codex isn't shown its MCP tools and has to look them up: without their names in the message, a small model
    // answers as if it had none. How to use them is in the standing rules.
    const tools = turn.cards ? ['ask_user', ...(req.memberTool ? req.memberTools ?? basicNames : [])] : undefined;
    attempted = true;
    const reply = await server.request('turn/start', {
      threadId,
      input: [{ type: 'text', text: turnText(message, { tools }), text_elements: [] }],
      cwd: req.cwd,
      approvalPolicy: 'never',
      sandboxPolicy: sandbox.policy,
      ...(req.model && { model: req.model }),
      ...(req.effort && { effort: req.effort }),
      ...(req.jsonSchema && { outputSchema: req.jsonSchema }),
    });
    turn.begin(String(reply.turn.id));
    if (turn.stopping) interrupt();
    await turn.ended;
    return turn.outcome(threadId, req.jsonSchema !== undefined);
  } catch (e) {
    if (!turn.failure && !turn.stopping) turn.failure = String((e as Error).message ?? e);
    const out = turn.outcome(threadId);
    if (req.once && !turn.stopping && (!attempted || e instanceof CodexRpcError && !e.sent)) out.unsent = true;
    return out;
  } finally {
    signal.removeEventListener('abort', onAbort);
    turn.over = true;
    ready?.(false);
    unlisten();
    turn.closeForms();
    await inbox?.finish();
    server.release(unconfirmed);
  }
}

/** The events of one turn, by the thread's notifications; ended by its `turn/completed`, a stop or the server going. */
class CodexTurn implements ThreadListener {
  turnId?: string;
  stopping = false;
  /** The run is done with this turn. */
  over = false;
  failure?: string;
  /** The server said the thread to resume doesn't exist. */
  lostThread = false;
  text = '';
  readonly ended: Promise<void>;
  private end!: () => void;
  private status?: string;
  private usage?: Usage;
  private lastMessage = '';
  private lastRetry?: string;
  /** The thread's running token totals as last reported, which this turn's usage is measured from. */
  private totals?: { input: number; cached: number; output: number };
  private readonly said = new Map<string, string>();
  private readonly startedTools = new Set<string>();
  private plan?: string;
  cards?: CodexQuestions;
  private readonly forms = new Map<string, () => void>();
  private readonly timers = new TurnTimers((e) => this.emit(e));

  closeForms(): void {
    for (const close of this.forms.values()) close();
    this.forms.clear();
  }


  constructor(
    private readonly cwd: string,
    private readonly emit: (e: AgentEvent) => void,
    private readonly inbox?: CodexInbox,
    private readonly ask?: RunRequest['askUser'],
    private readonly member?: RunRequest['memberTool'],
    /** The thread has the prompt. */
    private readonly begun = () => {},
    private readonly names?: RunRequest['memberTools'],
  ) {
    this.ended = new Promise((resolve) => (this.end = resolve));
  }

  lost(diagnostic: string, exit: string): void {
    if (this.status) return;
    this.inbox?.close();
    this.failure ??= diagnostic || this.lastRetry || exit;
    this.end();
  }

  begin(turnId: string): void {
    if (this.turnId || !turnId) return;
    this.turnId = turnId;
    this.begun();
  }

  notification(method: string, p: any): void {
    // Before this turn has an ID, only its start and the thread's running totals can be told apart from another turn.
    if (method === 'turn/started') this.begin(String(p.turn?.id ?? ''));
    if (method === 'thread/tokenUsage/updated') return this.tokens(p);
    if (!this.turnId || (p.turnId ?? p.turn?.id) !== this.turnId) return;
    switch (method) {
      case 'turn/started':
        return this.inbox?.start(p.threadId, this.turnId);
      case 'item/agentMessage/delta':
        return this.say(String(p.itemId ?? ''), String(p.delta ?? ''), false);
      case 'item/started':
      case 'item/completed': {
        const item = p.item;
        if (item?.type === 'mcpToolCall' && this.cards && item.server === this.cards.name &&
            (item.tool === 'ask_user' || (this.member && memberName(item.tool, this.names)))) {
          if (this.stopping || this.status || !this.ask || typeof item.id !== 'string' || !item.id) return;
          if (method === 'item/started' && !this.forms.has(item.id)) {
            const close = this.cards.start(p.threadId, this.turnId, item, this.ask, (delta) => this.emit({ kind: 'text', delta, newBlock: true }), this.member);
            this.forms.set(item.id, close);
          } else if (method === 'item/completed') {
            if (!this.cards.completed(p.threadId, this.turnId, item)) {
              this.emit({ kind: 'text', delta: t().question.codexUnavailable, newBlock: true });
            }
          }
          return;
        }
        return this.item(item ?? {}, method === 'item/completed');
      }
      case 'turn/plan/updated': {
        const steps = Array.isArray(p.plan) ? p.plan.length : 0;
        if (!this.plan) this.tool((this.plan = `plan:${this.turnId}`), 'Plan', t().cli.items(steps));
        return;
      }
      case 'error': {
        const message = String(p.error?.message ?? t().cli.codexError);
        if (p.willRetry) {
          this.lastRetry = message;
          const retry = /(\d+\/\d+)/.exec(message);
          this.emit({ kind: 'reconnecting', message: retry && /model is at capacity/i.test(message) ? t().cli.capacityRetry(retry[1]) : message });
        } else this.failure = message;
        return;
      }
      case 'turn/completed': {
        this.closeForms();
        this.inbox?.close();
        const turn = p.turn ?? {};
        this.status = String(turn.status ?? 'failed');
        if (this.status === 'failed') this.failure = String(turn.error?.message ?? this.failure ?? t().cli.turnFailed);
        if (this.plan) this.emit({ kind: 'tool_done', id: this.plan, ok: true });
        if (this.usage) this.emit({ kind: 'usage', usage: this.usage });
        this.end();
        return;
      }
    }
  }

  outcome(sessionId: string | undefined, structured = false): RunOutcome {
    const base = { text: this.text, sessionId, usage: this.usage, sessionLost: this.lostThread };
    if (this.stopping && this.status !== 'completed') return { ...base, ok: false, error: t().cli.stopped };
    if (this.status === 'completed' && !this.failure) {
      return { ...base, ok: true, ...(structured && { structured: tryParseJson(this.lastMessage.trim()) }) };
    }
    if (this.status === 'interrupted') return { ...base, ok: false, error: String(this.failure ?? t().cli.stopped) };
    return { ...base, ok: false, error: this.failure ?? this.lastRetry ?? t().cli.turnFailed };
  }

  /**
   * A thread's token totals: those reported before this turn are where it starts from (a resumed thread reports its
   * old totals), and each one in it adds what grew since. A repeat of the same totals adds nothing.
   */
  private tokens(p: any): void {
    const total = p.tokenUsage?.total;
    if (!total) return;
    const now = { input: total.inputTokens ?? 0, cached: total.cachedInputTokens ?? 0, output: total.outputTokens ?? 0 };
    if (this.turnId && p.turnId === this.turnId) {
      const last = p.tokenUsage.last ?? {};
      const grew = this.totals
        ? { input: now.input - this.totals.input, cached: now.cached - this.totals.cached, output: now.output - this.totals.output }
        : { input: last.inputTokens ?? 0, cached: last.cachedInputTokens ?? 0, output: last.outputTokens ?? 0 };
      const u = this.usage ?? { input: 0, output: 0, cached: 0 };
      this.usage = { input: u.input + Math.max(0, grew.input), output: u.output + Math.max(0, grew.output), cached: (u.cached ?? 0) + Math.max(0, grew.cached) };
    }
    this.totals = now;
  }

  private say(id: string, delta: string, whole: boolean): void {
    const prev = this.said.get(id);
    if (prev === undefined) {
      if (!delta) return;
      const newBlock = this.text.length > 0;
      this.text += (newBlock ? '\n\n' : '') + delta;
      this.said.set(id, delta);
      this.emit({ kind: 'text', delta, newBlock });
      return;
    }
    // The completed item carries the whole message: only what the deltas haven't shown yet is new.
    const more = whole ? (delta.startsWith(prev) ? delta.slice(prev.length) : '') : delta;
    if (!more) return;
    this.text += more;
    this.said.set(id, prev + more);
    this.emit({ kind: 'text', delta: more });
  }

  private item(item: any, completed: boolean): void {
    const id = String(item.id ?? '');
    switch (item.type) {
      case 'userMessage':
        if (!completed) this.inbox?.read(item.clientId);
        break;
      case 'agentMessage':
        if (completed) {
          this.say(id, String(item.text ?? ''), true);
          this.lastMessage = String(item.text ?? '');
        }
        break;
      case 'commandExecution': {
        const { name, detail } = shellLabel(item);
        this.tool(id, name, detail);
        if (completed) this.emit({ kind: 'tool_done', id, ok: item.exitCode === 0 || item.status === 'completed' });
        break;
      }
      case 'fileChange': {
        const paths = (Array.isArray(item.changes) ? item.changes : []).map((c: any) => shortPath(String(c.path ?? ''), this.cwd));
        this.tool(id, 'Edit', truncate(paths.join(', '), 140));
        if (completed) this.emit({ kind: 'tool_done', id, ok: item.status === 'completed' });
        break;
      }
      case 'mcpToolCall': {
        const { name, detail }: ToolLabel = item.server === 'fastsh' ? fastshLabel(item.tool, item.arguments) : { name: `${item.server ?? 'mcp'}.${item.tool ?? ''}` };
        this.tool(id, name, detail);
        if (completed) this.emit({ kind: 'tool_done', id, ok: item.status !== 'failed' });
        break;
      }
      case 'webSearch':
        this.tool(id, 'WebSearch', truncate(String(item.query ?? ''), 140));
        if (completed) this.emit({ kind: 'tool_done', id, ok: true });
        break;
      case 'imageGeneration': {
        this.tool(id, 'ImageGeneration');
        if (!completed) break;
        const ok = !item.failure && item.status !== 'failed';
        this.emit({ kind: 'tool_done', id, ok });
        if (ok && typeof item.savedPath === 'string' && item.savedPath) this.emit({ kind: 'image', path: item.savedPath });
        break;
      }
      // Its `clock.sleep` tool, which a message to the turn cuts short (P01S31 D8). Set, the tool has done its part.
      case 'sleep':
        if (!completed) {
          if (this.startedTools.has(id)) break;
          const ms = Number(item.durationMs) || 0;
          this.tool(id, 'sleep', formatDuration(ms));
          this.emit({ kind: 'tool_done', id, ok: true });
          this.timers.set(id, { kind: 'wakeup', dueAt: (Number(item.startedAtMs) || Date.now()) + ms });
        } else {
          const at = Number(item.completedAtMs) || Date.now();
          // One cut short ends the same way, only sooner. Both times are the server's own.
          const woke = this.timers.has(id) && at >= (Number(item.startedAtMs) || 0) + (Number(item.durationMs) || 0);
          this.timers.end(id, woke ? 'completed' : 'stopped');
          if (woke) this.emit({ kind: 'wake', at });
        }
        break;
    }
  }

  private tool(id: string, name: string, detail?: string): void {
    if (this.startedTools.has(id)) return;
    this.startedTools.add(id);
    this.emit({ kind: 'tool', id, name, detail });
  }
}
