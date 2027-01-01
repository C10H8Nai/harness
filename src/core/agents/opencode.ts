import { createHash, randomUUID } from 'node:crypto';
import { helper, unverified } from './record';
import { mkdir, realpath, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { t } from '../../i18n';
import type { AgentAdapter, AgentEvent, AgentId, AgentLimits, AgentStatus, Autonomy, CompactOutcome, ContextUsage, NativeCommand, RunOutcome, RunRequest, Usage } from '../types';
import { type JsonlRun, type Logger, nullLogger, resolveBinaries, resolveBinary, runJsonl, truncate, tryParseJson } from '../proc';
import { acceptsQuestions } from '../questions';
import { memberToolNames, OpenCodeTimers } from './opencodeQuestions';
import { compactSession, runInteractive, serverCommands } from './opencodeServer';
import { agentName } from '../appearance';
import { withToolNames } from '../prompts/assemble';
import { shortPath } from './claude';

/** A member that runs OpenCode, as its `harness.extraAgents` entry describes it. */
export interface OpenCodeMember {
  /** Only for local models that need the text protocol instead of native questions. */
  textQuestions?: boolean;
  /** The CLI; empty: `opencode` on PATH, then the one OpenCode Desktop ships. */
  path?: string;
  /** The member's own config folder (`OPENCODE_CONFIG_DIR`); empty: OpenCode's own. */
  home?: string;
  /** The OpenCode agent each Harness permission runs as; none: the CLI's default agent. */
  cliAgents?: Partial<Record<Autonomy, string>>;
  /** Files and folders in its home that it can't open while other members are in the chat. */
  privateFiles?: string[];
  recordAnswers?: boolean;
  /** Seconds without any event before a run is stopped. */
  idleSeconds?: number;
  /** Seconds a run may take at most. */
  maxSeconds?: number;
}

export const OPENCODE_IDLE_SECONDS = 600;
const COMPACT_DESCRIPTION = 'Summarize the conversation so far to free up context';
export const OPENCODE_MAX_SECONDS = 3600;
/** The CLI calls around a run (agent list, session check) answer within seconds; this only stops a stuck one. */
const HELPER_TIMEOUT_MS = 60_000;

interface Rule {
  action: string;
  resource: string;
  effect: 'allow' | 'deny';
}

/**
 * Own the server for interactive work, or let `run --standalone` own it for a one-shot command.
 * Both paths apply the same permission override and member home.
 */
export class OpenCodeAdapter implements AgentAdapter {
  /** OpenCode reads `instructions` files for every request and tells the model itself when one changed. */
  readonly standing = { live: true, tools: 'When the question tool is offered, use it for user input. Never ask for secrets or permissions.' };
  // The CLI tells the model its working directory (P01S27 §5, checked in its session records).
  readonly tellsCwd = true;

  // The setting can change between two runs, so both are read each time.
  userQuestions() { return this.member().textQuestions === true ? 'text' as const : 'interactive' as const; }
  get recordAnswers(): string | undefined { return this.member().recordAnswers === true ? '2.6.7' : undefined; }
  get memberQuestions(): boolean { return this.userQuestions() === 'interactive'; }

  constructor(
    readonly id: AgentId,
    private readonly member: () => OpenCodeMember,
    private readonly log: Logger = nullLogger,
    /** Where the standing rules are written for the CLI to read. */
    private readonly rulesDir = join(tmpdir(), 'harness-rules'),
  ) {}

  /** One file per text, and left alone once written: another tab's CLI may be reading it. */
  private async writeRules(text: string): Promise<string> {
    const file = join(this.rulesDir, createHash('sha256').update(text).digest('hex').slice(0, 16) + '.md');
    if (await readFile(file, 'utf8').catch(() => undefined) !== text) {
      await mkdir(this.rulesDir, { recursive: true });
      // Put in place whole: another tab may be starting with the same text.
      const part = file + '.' + randomUUID();
      await writeFile(part, text);
      await rename(part, file);
    }
    return file;
  }

  async detect(): Promise<AgentStatus> {
    const path = await this.binary();
    if (!path) return { id: this.id, installed: false, error: t().cli.notFound(this.member().path?.trim() || 'opencode') };
    if (!this.home()) return { id: this.id, installed: false, path, error: t().cli.homeNotAbsolute(this.member().home ?? '') };
    const res = await this.cli(path, ['--version'], homedir(), {});
    if (res.code !== 0) return { id: this.id, installed: false, path, error: res.stderr.trim() || t().cli.exited('opencode', res.code) };
    return { id: this.id, installed: true, version: res.out.trim(), path };
  }

  async run(req: RunRequest, onEvent: (e: AgentEvent) => void, signal: AbortSignal): Promise<RunOutcome> {
    const m = this.member();
    if (req.record) return this.record(m, req, onEvent, signal);
    const autonomy: Autonomy = req.ephemeral ? 'readonly' : req.autonomy;
    const idleSeconds = seconds(m.idleSeconds, OPENCODE_IDLE_SECONDS);
    const maxSeconds = seconds(m.maxSeconds, OPENCODE_MAX_SECONDS);
    // Stop and the overall limit cover the whole call, the CLI calls before and after the run included. Both timers
    // end it the way Stop does; only the reason shown differs.
    const ac = new AbortController();
    const stop = () => ac.abort();
    if (signal.aborted) ac.abort();
    else signal.addEventListener('abort', stop, { once: true });
    let expired: string | undefined;
    const timers = new OpenCodeTimers(idleSeconds, maxSeconds, (limit) => {
      expired ??= limit === 'idle' ? t().cli.idleTimeout(idleSeconds) : t().cli.maxTimeout(maxSeconds);
      ac.abort();
    });
    const interactive = !!req.askUser && !!req.inbox && acceptsQuestions(req) && this.userQuestions() === 'interactive';
    let ready: (ok: boolean) => void = () => {};
    if (req.memberTool && req.inbox) {
      req.inbox.memberReady = new Promise((resolve) => { ready = resolve; });
      // A second member can ask while the CLI is still starting up.
      req.inbox.writeMember = async () => 'unconfirmed';
    }
    const state = new OpenCodeStream(req.cwd, onEvent, this.log);
    let notice: string | undefined;
    // Every failure says whether the session is gone, so no other "not found" (a plugin, a model) drops a live one.
    const fail = (error: string, sessionLost = false): RunOutcome => ({
      ok: false,
      text: state.text,
      sessionId: state.sessionId ?? req.sessionId,
      usage: state.usage,
      context: state.context,
      error: signal.aborted ? t().cli.stopped : (expired ?? error),
      sessionLost,
      ...(notice && { notice }),
    });
    try {
      if (req.answering && (!interactive || !req.memberTool)) return fail(t().question.opencodeUnavailable);
      const path = await this.binary();
      if (!path) return { ...fail(t().cli.notFound(m.path?.trim() || 'opencode')), ...(req.once && { unsent: true as const }) };
      const home = this.home();
      if (!home) return fail(t().cli.homeNotAbsolute(m.home ?? ''));
      const env = this.env(autonomy, home);

      // The limits go into every agent the CLI has, read now: one the user added or made the default since gets them too.
      let agents: string[];
      try {
        agents = (await this.agentList(path, req.cwd, env, ac.signal)).map((a) => a.id);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
      const agent = m.cliAgents?.[autonomy]?.trim();
      if (agent && !agents.includes(agent)) return fail(t().cli.agentMissing(agent));

      // OpenCode starts a new conversation under an id it doesn't know, without a word: check it first. Only its own
      // "Session not found" means the session is gone; the orchestrator then starts afresh with the chat as context.
      if (req.sessionId) {
        const res = await this.cli(path, ['session', 'export', req.sessionId, '--standalone'], req.cwd, env, ac.signal);
        if (ac.signal.aborted) return fail(t().cli.stopped);
        if (res.code !== 0 && /session not found/i.test(res.stderr)) {
          return fail(res.stderr.trim().split('\n').pop() || `Session not found: ${req.sessionId}`, true);
        }
      }

      const args = ['run', '--format', 'json', '--standalone'];
      if (agent) args.push('--agent', agent);
      if (req.model) args.push('--model', req.model);
      if (req.sessionId) args.push('--session', req.sessionId);
      if (req.ephemeral) args.push('--archived');
      if (autonomy === 'full') args.push('--auto');
      // OpenCode prefixes the names of the teammate tools: a local model needs to be told which ones they are.
      const named = this.memberQuestions && !req.ephemeral ? memberToolNames(req.cwd, req.memberTools).tools : undefined;
      const rules = req.systemPrompt && await this.writeRules(withToolNames(req.systemPrompt, named));
      // Read from the settings as they are: an entry may be of the wrong type.
      const hidden = req.shared?.() && Array.isArray(m.privateFiles) ? m.privateFiles.filter((f) => typeof f === 'string' && f.trim()) : [];
      const config = (tools?: string[]) => opencodeConfig(autonomy, req.cwd, home, agents, tools, hidden, rules);
      const runEnv = { ...env, OPENCODE_CONFIG_CONTENT: config() };

      // Full access has a shell, which no permission rule stops from writing the member's config: say so afterwards.
      const before = autonomy === 'full' ? await configDigest(home) : undefined;
      timers.event();
      let res: Pick<JsonlRun, 'code' | 'stderr' | 'unsent'> = { code: 0, stderr: '' };
      let used = false;
      try {
        // `run` has no way to start one of the CLI's own commands (2.6.6): they need the server (P01S16C02 D5).
        if (interactive || req.textTurn || req.native) {
          used = await runInteractive({
            label: agentName(this.id), binary: path, agents, agent, req, timers, env, signal: ac.signal, prompt: req.prompt, ready, config,
            handle: (event) => state.handle(event),
          });
          // A fresh CLI invocation could silently create a conversation under a missing ID.
          if (!used && req.once) return { ...fail(t().question.opencodeUnavailable), unsent: true };
          if (!used && req.native) return fail(t().commands.serverUnavailable(agentName(this.id)));
          if (!used && req.textTurn && (req.textFallback === undefined || !req.textTurn())) return fail(t().question.localUnavailable);
          if (!used) notice = t().question.opencodeUnavailable;
        }
        if (!used && !req.answering && !ac.signal.aborted) {
          ready(false);
          // The non-interactive command reads through EOF before it begins.
          // Avoid a second, incompatible title-generation request on the local text fallback.
          if (req.textTurn && !req.sessionId) args.push('--title', 'Harness ' + new Date().toISOString());
          const stdin = req.textTurn ? req.textFallback! : req.prompt;
          res = await runJsonl(path, args, { cwd: req.cwd, stdin, signal: ac.signal, env: runEnv, log: this.log }, (line) => {
            if (!expired) timers.event();
            state.handle(tryParseJson(line));
          });
        } else if (!used) return fail(t().question.opencodeUnavailable);
      } catch (error) {
        state.failure = error instanceof Error ? error.message : t().question.opencodeLost;
      }
      timers.endIdle();
      const changed = before && configChanges(before, await configDigest(home));
      if (changed?.length) notice = [notice, t().cli.configChanged(changed.join(', '))].filter(Boolean).join('\n');
      if (ac.signal.aborted) return fail(t().cli.stopped);
      if (state.failure || res.code !== 0) {
        return { ...fail(state.failure ?? (res.stderr.trim().split('\n').slice(-3).join('\n') || t().cli.exited('opencode', res.code))), unsent: res.unsent };
      }
      const sessionId = state.sessionId ?? req.sessionId;
      let model = req.model;
      if (sessionId && !model && !req.ephemeral) {
        model = await this.usedModel(path, sessionId, req.cwd, env, ac.signal);
        if (ac.signal.aborted) return fail(t().cli.stopped);
        if (model) onEvent({ kind: 'model', model });
      }
      if (!req.ephemeral && state.context && model?.startsWith('lmstudio/')) {
        const id = model.slice('lmstudio/'.length).split('#')[0];
        const limit = await this.lmStudioWindow(path, req.cwd, runEnv, id, ac.signal);
        if (limit !== undefined) state.context.limit = limit;
      }
      const structured = req.jsonSchema ? tryParseJson(state.lastText.trim()) : undefined;
      return { ok: true, text: state.text, sessionId, usage: state.usage, context: state.context, structured, ...(notice && { notice }) };
    } finally {
      timers.close();
      ready(false);
      if (req.inbox) delete req.inbox.writeMember;
      signal.removeEventListener('abort', stop);
    }
  }

  /**
   * The CLI's commands for this folder, read from a private server that runs nothing (P01S16C02 D4), with the access
   * they would run with: below full access a project's own config, its commands included, isn't loaded.
   */
  async listCommands(cwd: string, autonomy: Autonomy): Promise<NativeCommand[]> {
    const path = await this.binary();
    if (!path) throw new Error(t().cli.notFound(this.member().path?.trim() || 'opencode'));
    const home = this.home();
    if (!home) throw new Error(t().cli.homeNotAbsolute(this.member().home ?? ''));
    const listed = await serverCommands({ binary: path, cwd, env: this.env(autonomy, home) });
    return [
      { name: 'compact', description: COMPACT_DESCRIPTION, kind: 'compact' },
      ...listed.filter((c) => c.name !== 'compact').map((c) => ({ ...c, kind: 'prompt' as const })),
    ];
  }

  /** Compacts the session on a private server, with the chat's access, agent and model for the summary run (D5). */
  async compact(req: { sessionId: string; cwd: string; autonomy: Autonomy; model?: string }, signal: AbortSignal): Promise<CompactOutcome> {
    const path = await this.binary();
    if (!path) return { ok: false, error: t().cli.notFound(this.member().path?.trim() || 'opencode') };
    const home = this.home();
    if (!home) return { ok: false, error: t().cli.homeNotAbsolute(this.member().home ?? '') };
    const env = this.env(req.autonomy, home);
    let agents: string[];
    try {
      agents = (await this.agentList(path, req.cwd, env, signal)).map((a) => a.id);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    // The agent and model a turn at this access would run with (D5).
    const agent = this.member().cliAgents?.[req.autonomy]?.trim();
    if (agent && !agents.includes(agent)) return { ok: false, error: t().cli.agentMissing(agent) };
    const config = JSON.parse(opencodeConfig(req.autonomy, req.cwd, home, agents));
    // Nothing to ask anyone while summarising, as for any command of its own.
    const deny = { action: 'question', resource: '*', effect: 'deny' };
    config.permissions.push(deny);
    for (const id of agents) config.agents[id].permissions.push(deny);
    return compactSession({ label: agentName(this.id), binary: path, cwd: req.cwd, env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }, sessionId: req.sessionId, agent, agents, model: req.model, signal });
  }

  /** No subscription quota: neither window exists, so routing never holds one against it. */
  async readLimits(): Promise<AgentLimits> {
    return { fiveHour: null, weekly: null, updatedAt: Date.now() };
  }

  /** Every model the CLI reports, as `provider/model`. */
  async listModels(): Promise<string[]> {
    const path = await this.binary();
    const home = this.home();
    if (!path || !home) return [];
    const res = await this.cli(path, ['models', '--standalone'], homedir(), this.env('readonly', home));
    if (res.code !== 0) throw new Error(res.stderr.trim() || t().cli.exited('opencode', res.code));
    return res.out.split('\n').map((l) => l.trim()).filter((l) => /^[^\s/]+\/\S+$/.test(l));
  }

  /** The agents the CEO can map a permission to: the primary ones the CLI shows. */
  async listAgents(): Promise<string[]> {
    const path = await this.binary();
    const home = this.home();
    if (!path || !home) return [];
    const agents = await this.agentList(path, homedir(), this.env('readonly', home));
    return agents.filter((a) => a.mode === 'primary' && !a.hidden).map((a) => a.id);
  }

  /**
   * The version of the file a new member would run, once its help says it is OpenCode: any program prints a version,
   * and a member on another program would only fail at its first message. Calls no model; `signal` stops both calls.
   */
  async probe(signal?: AbortSignal, knownVersion?: string): Promise<{ version: string } | { error: string }> {
    const path = await this.binary();
    if (!path) return { error: t().cli.notFound(this.member().path?.trim() || 'opencode') };
    const [version, help] = await Promise.all([
      knownVersion === undefined
        ? this.cli(path, ['--version'], homedir(), {}, signal, 10_000)
        : Promise.resolve({ out: knownVersion, stderr: '', code: 0, aborted: false }),
      this.cli(path, ['--help'], homedir(), {}, signal, 10_000),
    ]);
    if (version.aborted || help.aborted) return { error: signal?.aborted ? t().addMember.cancel : t().detectors.timeout };
    if (version.code !== 0) return { error: version.stderr.trim() || t().cli.exited('opencode', version.code) };
    if (!/\bopencode\b/i.test(`${help.out}\n${help.stderr}`)) return { error: t().cli.notOpenCode };
    // Some builds print "opencode v2.4.5": the wizard already says OpenCode.
    return { version: version.out.trim().replace(/^opencode\s+/i, '') };
  }

  /**
   * The agents a new member can run as, with what each says it does, or why there are none: the add-member wizard
   * shows the reason and still offers the CLI's default agent, so a failure is a value here, not an exception.
   */
  async agentChoices(signal?: AbortSignal, timeout = HELPER_TIMEOUT_MS): Promise<{ agents: { id: string; description?: string }[] } | { error: string }> {
    const path = await this.binary();
    if (!path) return { error: t().cli.notFound(this.member().path?.trim() || 'opencode') };
    const home = this.home();
    if (!home) return { error: t().cli.homeNotAbsolute(this.member().home ?? '') };
    try {
      const agents = await this.agentList(path, homedir(), this.env('readonly', home), signal, timeout, true);
      return {
        agents: agents
          .filter((a) => a.mode === 'primary' && !a.hidden)
          .map((a) => ({ id: a.id, ...(typeof a.description === 'string' && a.description.trim() && { description: a.description.trim() }) })),
      };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }

  private async record(m: OpenCodeMember, req: RunRequest, emit: (e: AgentEvent) => void, signal: AbortSignal): Promise<RunOutcome> {
    const path = await this.binary();
    const home = this.home();
    if (!path || !home || m.recordAnswers !== true) return unverified();
    const cwd = req.cwd;
    const env = this.env('readonly', home);
    const list = tryParseJson(await helper(path, ['debug', 'agents', '--standalone'], cwd, env, signal) ?? '');
    if (!Array.isArray(list) || !list.length || list.some(a => typeof a?.id !== 'string' || !a.id.trim())) return unverified();
    const agents = list.map(a => a.id);
    const agent = m.cliAgents?.readonly?.trim();
    if (agent && !agents.includes(agent)) return unverified();
    const hidden = Array.isArray(m.privateFiles) ? m.privateFiles.filter(f => typeof f === 'string' && f.trim()) : [];
    if (hidden.length) {
      // A search inside the project needs no external-directory permission. Fail closed for overlapping roots.
      const project = await realpath(cwd);
      const config = await realpath(home);
      const outside = (p: string) => isAbsolute(p) || /^\.\.(?:[\\/]|$)/.test(p);
      if (!outside(relative(project, config)) || !outside(relative(config, project)) ||
          hidden.some(f => outside(relative(home, resolve(home, f.trim()))))) return unverified();
    }
    env.OPENCODE_CONFIG_CONTENT = opencodeConfig('readonly', cwd, home, agents, [], hidden, undefined, !!hidden.length);
    const args = ['run', '--format', 'json', '--standalone', '--archived'];
    if (agent) args.push('--agent', agent);
    if (req.model) args.push('--model', req.model);
    const state = new OpenCodeStream(cwd, emit, nullLogger);
    const res = await runJsonl(path, args, { cwd, env, signal, stdin: req.prompt }, line => state.handle(tryParseJson(line)));
    const id = state.sessionId;
    const cleaned = id && /^ses_[a-zA-Z0-9_-]+$/.test(id) &&
      await helper(path, ['session', 'delete', id, '--standalone'], cwd, env) !== undefined;
    return { ok: !!cleaned && res.code === 0 && !state.failure, text: state.text, usage: state.usage,
      stopped: res.aborted, recordExit: res.code, error: state.failure || res.stderr };
  }

  private async binary(): Promise<string | undefined> {
    const set = this.member().path?.trim();
    const found = await resolveBinary(set || 'opencode');
    if (found) return found;
    const desktop = desktopCliPaths();
    // The wizard saved Desktop's absolute path before the CLI moved. Never redirect a custom path to PATH.
    if (set && (!isAbsolute(set) || !desktop.some((path) => samePath(path, set)))) return undefined;
    for (const path of desktop) {
      const cli = await resolveBinary(path);
      if (cli) return cli;
    }
    return undefined;
  }

  /**
   * The member's home as an absolute path, the one the CLI, the rules and the config check all use: the folder set for
   * it (`~` is the user's home folder), else the one OpenCode reads by itself. None for a relative folder, which each
   * call would resolve against a different working folder.
   */
  private home(): string | undefined {
    const set = this.member().home?.trim();
    if (!set) return process.env.OPENCODE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode');
    const path = set === '~' || /^~[\\/]/.test(set) ? join(homedir(), set.slice(1)) : set;
    return isAbsolute(path) ? resolve(path) : undefined;
  }

  private env(autonomy: Autonomy, home: string): NodeJS.ProcessEnv {
    return {
      // Only a home of its own is passed on; otherwise OpenCode finds its folder as usual.
      ...(this.member().home?.trim() && { OPENCODE_CONFIG_DIR: home }),
      // A project's own config could open what the allowlist closes; full access loads it as usual.
      ...(autonomy !== 'full' && { OPENCODE_DISABLE_PROJECT_CONFIG: '1' }),
    };
  }

  /** The CLI's agents. Throws unless it names every one of them: an agent left out would run without the limits. */
  private async agentList(
    path: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
    timeout = HELPER_TIMEOUT_MS,
    allowEmpty = false,
  ): Promise<{ id: string; mode?: string; hidden?: boolean; description?: unknown }[]> {
    const res = await this.cli(path, ['debug', 'agents', '--standalone'], cwd, env, signal, timeout);
    if (res.aborted) throw new Error(signal?.aborted ? t().addMember.cancel : t().detectors.timeout);
    const list = tryParseJson(res.out);
    if (res.code !== 0 || !Array.isArray(list)) {
      throw new Error(t().cli.agentsUnreadable(res.stderr.trim().split('\n').slice(-3).join('\n') || t().cli.exited('opencode', res.code)));
    }
    if ((!allowEmpty && !list.length) || list.some((a) => typeof a?.id !== 'string' || !a.id.trim())) throw new Error(t().cli.agentsInvalid);
    return list;
  }

  /** The model of the session's last answer, which OpenCode records even when Harness pinned none. */
  private async usedModel(path: string, sessionId: string, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string | undefined> {
    const res = await this.cli(path, ['session', 'export', sessionId, '--standalone'], cwd, env, signal);
    const data = tryParseJson(res.out.slice(Math.max(0, res.out.indexOf('{'))));
    const messages: any[] = Array.isArray(data?.messages) ? data.messages : [];
    const model = [...messages].reverse().find((x) => x?.type === 'assistant' && typeof x.model?.id === 'string')?.model;
    return model && (model.providerID ? `${model.providerID}/${model.id}` : model.id);
  }

  /** Optional metadata for a finished answer. Use the same config sources and precedence as the CLI's provider. */
  private async lmStudioWindow(path: string, cwd: string, env: NodeJS.ProcessEnv, model: string, stop: AbortSignal): Promise<number | undefined> {
    const signal = AbortSignal.any([stop, AbortSignal.timeout(3000)]);
    try {
      const config = await this.cli(path, ['debug', 'config', '--standalone'], cwd, env, signal);
      const sources = tryParseJson(config.out);
      if (config.code !== 0 || !Array.isArray(sources)) return undefined;
      let base = 'http://127.0.0.1:1234';
      for (const source of sources) {
        const settings = source?.type === 'document' && source.info?.providers?.lmstudio?.settings;
        if (typeof settings?.baseURL === 'string') base = settings.baseURL;
      }
      const url = new URL(base);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
      url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(?:api\/)?v1$/, '') + '/api/v1/models';
      url.search = url.hash = '';
      const response = await fetch(url, { signal, redirect: 'error' });
      if (!response.ok) return undefined;
      return loadedContextLength((await response.json()).models, model);
    } catch {
      // An unavailable model server or unsupported CLI must not turn a completed reply into an error.
      return undefined;
    }
  }

  /** A CLI call that reads no stdin (it is closed at once, so nothing waits on it) and is cut off if it hangs. */
  private async cli(path: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal, timeout = HELPER_TIMEOUT_MS): Promise<JsonlRun & { out: string }> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    const stop = () => ac.abort();
    if (signal?.aborted) ac.abort();
    else signal?.addEventListener('abort', stop, { once: true });
    const lines: string[] = [];
    try {
      const res = await runJsonl(path, args, { cwd, env, signal: ac.signal, log: this.log }, (l) => lines.push(l));
      return { ...res, out: lines.join('\n') };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    }
  }
}

/** A model key may name several loaded instances. Use their window only when it is unambiguous. */
function loadedContextLength(models: unknown, id: string): number | undefined {
  if (!id || !Array.isArray(models)) return undefined;
  const instances = models.flatMap((model) => Array.isArray(model?.loaded_instances) ? model.loaded_instances : []);
  const exact = instances.filter((instance) => instance?.id === id);
  const matches = exact.length ? exact : models.find((model) => model?.key === id)?.loaded_instances;
  if (!Array.isArray(matches) || !matches.length) return undefined;
  const length = matches[0]?.config?.context_length;
  return Number.isSafeInteger(length) && length > 0 && matches.every((instance) => instance?.config?.context_length === length) ? length : undefined;
}

/**
 * The rules Harness adds for a permission, last match wins. Read-only and edits deny everything, then allow only their
 * tools; edits stay in the working folder. The member may read its home, and write it with edits. Its config files
 * stay out of the edit tools' reach, at full access too. Paths are written every way OpenCode's edit check may see
 * them: relative to the working folder, absolute on another drive, with either slash.
 */
export function opencodePermissions(autonomy: Autonomy, cwd: string, home: string): Rule[] {
  const rule = (effect: Rule['effect'], action: string, resource: string): Rule => ({ action, resource, effect });
  const inside = (dir: string, rel: boolean) => forms(dir, cwd, rel).flatMap((d) => [`${d}/*`, `${d}\\*`, `${d}/**`]);
  const protect = [...['opencode.json', 'opencode.jsonc'].flatMap((f) => forms(join(home, f), cwd, true)), ...inside(join(home, 'agents'), true)].map((r) =>
    rule('deny', 'edit', r),
  );
  if (autonomy === 'full') return protect;
  const edits = autonomy === 'auto';
  return [
    rule('deny', '*', '*'),
    ...['read', 'glob', 'grep', ...(edits ? ['edit'] : [])].map((a) => rule('allow', a, '*')),
    rule('deny', 'read', '*.env'),
    rule('deny', 'read', '*.env.*'),
    // OpenCode lets edits reach the whole git repository; these keep them in the working folder, like the other CLIs.
    ...(edits ? [rule('deny', 'edit', '../*'), rule('deny', 'edit', '..\\*')] : []),
    ...inside(home, false).map((r) => rule('allow', 'external_directory', r)),
    // After the `../*` denial, so a home next to the working folder stays writable.
    ...(edits ? [...inside(home, true).map((r) => rule('allow', 'edit', r)), ...protect] : []),
  ];
}

/** The `OPENCODE_CONFIG_CONTENT` of a run: the rules at the top and in every agent, so no agent's own allowances win. */
export function opencodeConfig(autonomy: Autonomy, cwd: string, home: string, agents: string[], tools: string[] = [], hidden: string[] = [], rules?: string, closeHome = false): string {
  const base = opencodePermissions(autonomy, cwd, home).filter(r => !closeHome || r.action !== 'external_directory');
  const permissions = [...base, ...hidden.flatMap((f) => hide(resolve(home, f.trim()), cwd))];
  for (const action of tools) permissions.push({ action, resource: '*', effect: 'allow' });
  // Added to the instructions in the member's own config.
  return JSON.stringify({ permissions, ...(rules && { instructions: [rules] }), agents: Object.fromEntries(agents.map((a) => [a, { permissions }])) });
}

/**
 * Keeps a private file or folder from being opened or overwritten unread. `grep` can't be limited this way: OpenCode
 * matches its rule against the text searched for, so folder searches rely on an `.ignore` file in the member's home.
 */
function hide(p: string, cwd: string): Rule[] {
  const paths = forms(p, cwd, true).flatMap((d) => [d, `${d}/*`, `${d}\\*`]);
  return [
    ...['read', 'edit'].flatMap((action) => paths.map((resource): Rule => ({ action, resource, effect: 'deny' }))),
    // A command is matched as written: the last two names of the path catch the usual ways to name it.
    { action: 'shell', resource: `*${p.split(/[\\/]/).slice(-2).join('?')}*`, effect: 'deny' },
  ];
}

/** A path as OpenCode may match it: absolute, and with `rel` also relative to the working folder; both slashes. */
function forms(p: string, cwd: string, rel: boolean): string[] {
  const out = [p, p.replace(/\\/g, '/')];
  const r = relative(cwd, p);
  if (rel && r && !isAbsolute(r)) out.unshift(r, r.replace(/\\/g, '/'), r.replace(/\//g, '\\'));
  return [...new Set(out)];
}

export function seconds(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
}

/**
 * Where OpenCode is on this computer: every copy on PATH, the CLI OpenCode Desktop ships, and the files members in the
 * settings already use (`saved`). A file found twice is listed once.
 */
export async function openCodeCandidates(saved: readonly string[] = []): Promise<{ path: string; source: 'path' | 'desktop' | 'saved' }[]> {
  const out: { path: string; source: 'path' | 'desktop' | 'saved' }[] = [];
  const add = (path: string | undefined, source: 'path' | 'desktop' | 'saved') => {
    if (path && !out.some((c) => samePath(c.path, path))) out.push({ path, source });
  };
  for (const path of await resolveBinaries('opencode')) add(path, 'path');
  for (const path of desktopCliPaths()) add(await resolveBinary(path), 'desktop');
  for (const path of saved) add(await resolveBinary(path), 'saved');
  return out;
}

/** Windows paths differ in case only on paper. */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  return norm(a) === norm(b);
}

/** Windows Desktop now installs its CLI next to the app. Older builds put it under resources. */
function desktopCliPaths(): string[] {
  if (process.platform !== 'win32') return [];
  const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const dir = join(local, 'Programs', 'ai.opencode.desktop');
  return [join(dir, 'opencode-cli.exe'), join(dir, 'resources', 'opencode-cli.exe')];
}

/** The member's config files (the two config names and everything under `agents/`) by their hash. */
async function configDigest(home: string): Promise<Map<string, string>> {
  const under = await readdir(join(home, 'agents'), { recursive: true }).catch(() => [] as string[]);
  const names = ['opencode.json', 'opencode.jsonc', ...under.map((n) => join('agents', String(n)))];
  const out = new Map<string, string>();
  for (const name of names) {
    const body = await readFile(join(home, name)).catch(() => undefined);
    if (body) out.set(name.replace(/\\/g, '/'), createHash('sha256').update(body).digest('hex'));
  }
  return out;
}

function configChanges(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((n) => before.get(n) !== after.get(n));
}

class OpenCodeStream {
  sessionId?: string;
  usage?: Usage;
  /** From the latest model step (P01S12 T2): OpenCode gives no context figure and no window. */
  context?: ContextUsage;
  failure?: string;
  text = '';
  lastText = '';

  constructor(
    private readonly cwd: string,
    private readonly emit: (e: AgentEvent) => void,
    private readonly log: Logger,
  ) {}

  handle(ev: any): void {
    if (!ev || typeof ev !== 'object') return;
    if (!this.sessionId && typeof ev.sessionID === 'string' && ev.sessionID) {
      this.sessionId = ev.sessionID;
      this.emit({ kind: 'session', id: ev.sessionID });
    }
    const part = ev.part ?? {};
    switch (ev.type) {
      case 'text': {
        // A whole text block arrives at once: `run` has no deltas.
        const text = String(part.text ?? '');
        if (!text) return;
        const newBlock = this.text.length > 0;
        this.text += (newBlock ? '\n\n' : '') + text;
        this.lastText = text;
        this.emit({ kind: 'text', delta: text, newBlock });
        break;
      }
      case 'tool_use': {
        // Reported once the tool is done, so it starts and ends here.
        const id = String(part.id ?? part.partID ?? '');
        const name = String(part.tool ?? 'tool');
        this.emit({ kind: 'tool', id, name: name.charAt(0).toUpperCase() + name.slice(1), detail: toolDetail(part.state?.input, this.cwd) });
        this.emit({ kind: 'tool_done', id, ok: part.state?.status === 'completed' });
        break;
      }
      case 'step_finish': {
        // One entry per model step; Harness keeps the latest, so send the sum so far.
        const tk = part.tokens ?? {};
        const u = this.usage ?? { input: 0, output: 0, cached: 0 };
        this.usage = { input: u.input + (tk.input ?? 0), output: u.output + (tk.output ?? 0), cached: (u.cached ?? 0) + (tk.cache?.read ?? 0) };
        const used = (tk.input ?? 0) + (tk.output ?? 0) + (tk.reasoning ?? 0) + (tk.cache?.read ?? 0) + (tk.cache?.write ?? 0);
        this.context = { used, estimated: true };
        this.emit({ kind: 'usage', usage: this.usage });
        break;
      }
      case 'error':
        this.failure = String(ev.error?.message || ev.error?.type || 'opencode error');
        break;
      case 'retry':
        this.log.info(`opencode: retrying (attempt ${ev.attempt ?? '?'}): ${truncate(JSON.stringify(ev.error ?? ''), 300)}`);
        break;
    }
  }
}

function toolDetail(input: any, cwd: string): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  if (typeof input.command === 'string') return truncate(input.command, 140);
  const file = input.filePath ?? input.path;
  if (typeof input.pattern === 'string') return truncate(typeof file === 'string' ? t().cli.inPath(input.pattern, shortPath(file, cwd)) : input.pattern, 140);
  if (typeof file === 'string') return truncate(shortPath(file, cwd), 140);
  if (typeof input.url === 'string') return truncate(input.url, 140);
  return undefined;
}
