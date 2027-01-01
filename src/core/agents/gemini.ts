import { geminiRecord } from './record';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { geminiChoice, geminiEffortFlag, geminiVariant } from '../geminiModels';
import { t } from '../../i18n';
import { IMAGE_FILE } from '../paths';
import { prompts } from '../prompts';
import { briefed, turnText } from '../prompts/assemble';
import type { AgentAdapter, AgentEvent, AgentLimits, AgentStatus, CompactOutcome, ContextUsage, LimitWindow, ModelChoice, ModelRequest, NativeCommand, NativeCommandKind, RunOutcome, RunRequest, TaskTimer, Usage } from '../types';
import { acceptsQuestions } from '../questions';
import { type JsonlRun, type Logger, nullLogger, resolveBinary, runJsonl, runText, truncate, tryParseJson } from '../proc';
import { AcpInbox } from '../acp/inbox';
import { CHANGING, refuseAll, refuseReadonly } from '../acp/permission';
import { type ConfigOption, readAcpCommands, runAcpTurn } from '../acp/run';
import { shortPath } from './claude';
import { line } from './claudeTimers';
import { GeminiMembers } from './geminiMembers';
import { TurnTimers } from './turnTimers';

/** Linux caps a single argv string at 128 KiB, and `agy -p` only takes the prompt as an argument. */
const MAX_PROMPT_BYTES = 120_000;
/**
 * Read-only runs: deny rules for this session only. A tool that hits a deny rule fails and the agent carries on
 * (agy 1.5.21, verified live); a tool that headless mode merely cannot prompt for ends the whole turn without an
 * answer. Plan mode is not used: in print mode it drafts a plan artifact and waits for an approval that never comes.
 * MCP is denied as a whole because agy's own `agy-fast` server cannot be listed tool by tool.
 */
const READONLY_SETTINGS = JSON.stringify({ permissions: { deny: ['write_file(*)', 'command(*)', 'mcp(*)'] } });
/**
 * The same for read-only runs over ACP, which has no --settings (P01S15C09 D2): `--cli_dir_name` makes agy read its
 * settings from this folder beside the user's own. MCP is asked about instead of denied, because Harness's teammate
 * tools are MCP too. Deny goes before ask, and ask before allow, wherever the user has allowed something.
 */
const READONLY_DIR = 'harness-readonly';
const READONLY_RULES = { deny: ['write_file(*)', 'command(*)'], ask: ['mcp(*)'] };
/** The first agy that was seen to keep to those rules over ACP. */
const READONLY_ACP_SINCE = [1, 6, 4];
/**
 * Broken model output (an empty function call, an empty reply) or a cut stream. agy's agent loop usually
 * recovers by itself; when a run still ends on one without an answer, we resume the conversation.
 */
const MODEL_GLITCH = /improperly formatted function call|malformed function call|model output must contain either output text or tool calls|stream was interrupted|stream idle timeout/i;
const GLITCH_RETRIES = 2;
const MAX_EXTRA_DIRS = 16;
/**
 * agy's `session/prompt` usage covers that turn only (P01S17C01 task 1.2), so a resumed ACP turn shows its own token
 * figures. Checked with agy 1.6.1 on Windows (2026-12-21): the ACP turns of one session reported 629, 29 and 9 output
 * tokens, so a later turn never carries the earlier turns' output.
 */
const ACP_TURN_USAGE = true;
/**
 * agy's own commands the panel runs (P01S16C02 D1). Besides them only skills the user or the workspace installed run,
 * as a turn: agy's other modes may schedule work, start more agents or a browser, which the panel can't see or stop.
 */
const GEMINI_COMMANDS = new Map<string, NativeCommandKind>([['compact', 'compact'], ['usage', 'query']]);
/** How long agy gets to announce its commands. */
const LIST_TIMEOUT_MS = 15_000;
/** Thought levels a model slug may end with, when the CLI doesn't list its own. */
const LEVEL_IN_SLUG = /-(low|medium|high|xhigh|max)$/;
/**
 * Print mode reports steps in order and holds back those after a timer until it is over (agy 1.6.2, seen live), then
 * sends them all at once: what comes this soon after the end of one happened earlier.
 */
const HELD_BACK_MS = 500;

/**
 * Drives the official Antigravity CLI: `agy -p <prompt> --output-format stream-json`.
 * Events look like {"event":"init"|"step_update"|"result", <event>: {...}}.
 */
export class GeminiAdapter implements AgentAdapter {
  readonly id = 'gemini' as const;
  // The CLI tells the model its working directory (P01S27 §5, checked in its session records).
  readonly tellsCwd = true;
  readonly recordAnswers = '1.6.7';
  readonly memberQuestions = true;
  private models: string[] = [];
  /** Folders outside the workspace that a conversation's prompts named: later turns may go back to them. */
  private readonly extraDirs = new Map<string, string[]>();

  constructor(
    private readonly binary: () => string,
    private readonly log: Logger = nullLogger,
  ) {}

  /** Over `agy acp` (see `overAcp`), with any access. */
  userQuestions(): 'interactive' {
    return 'interactive';
  }

  /**
   * Model slugs can carry the effort. A team task's model is kept as the lead wrote it: taken as a pin, a bare slug
   * would gain a suffix and become another model.
   */
  chooseModel({ tier, pinned, pinnedEffort, assigned, models }: ModelRequest): ModelChoice {
    const usual = geminiChoice(tier, pinned, pinnedEffort, models);
    return pinned || !assigned ? usual : { model: assigned, effort: geminiVariant(assigned)?.effort ?? usual.effort };
  }

  async detect(): Promise<AgentStatus> {
    const path = await resolveBinary(this.binary());
    if (!path) return { id: this.id, installed: false, error: t().cli.agyNotInstalled };
    try {
      const version = (await runText(path, ['--version'])).split(/\s/).pop();
      return { id: this.id, installed: true, version, path };
    } catch (e) {
      return { id: this.id, installed: false, path, error: String(e) };
    }
  }

  async run(req: RunRequest, onEvent: (e: AgentEvent) => void, signal: AbortSignal): Promise<RunOutcome> {
    if (req.record) return geminiRecord((await resolveBinary(this.binary())) ?? this.binary(), req, onEvent, signal,
      geminiEffortFlag(req.model, this.models) ? req.effort : undefined);
    // First of all, so what is sent from here on keeps its order. Print mode reads no more input once it runs: what is
    // sent meanwhile waits for the end of the turn.
    const acp = overAcp(req);
    const inbox = acp && req.inbox ? new AcpInbox(req.inbox, signal) : undefined;
    let ready: (ok: boolean) => void = () => {};
    // A teammate can ask while the CLI still starts up: whether this turn has the tools to answer is known only then.
    if (req.memberTool && req.inbox) req.inbox.memberReady = new Promise((resolve) => { ready = resolve; });
    const images = new SessionImages(req.sessionId, onEvent);
    try {
      const path = (await resolveBinary(this.binary())) ?? this.binary();
      const out = acp ? await this.runAcp(path, req, images, inbox, ready, signal) : undefined;
      if (out) return out;
      ready(false);
      inbox?.close();
      if (req.once && acp) return { ok: false, text: '', unsent: true, error: t().question.geminiUnavailable };
      if (req.answering) return { ok: false, text: '', sessionId: req.sessionId, error: t().question.geminiUnavailable, sessionLost: false };
      return await this.runPrint(path, req, images.on, signal);
    } finally {
      ready(false);
      inbox?.close();
      images.flush();
    }
  }

  private async runPrint(path: string, req: RunRequest, onEvent: (e: AgentEvent) => void, signal: AbortSignal): Promise<RunOutcome> {
    const autonomy = req.noTools ? 'readonly' : req.autonomy;
    // Read-only = deny rules for writes, shell and MCP (--sandbox does not stop `echo > file` in the workspace).
    const hint = autonomy === 'readonly' ? prompts().readonlyGemini(false) : undefined;
    // A command of agy's own goes as typed, and only then are slash commands on (P01S16C02 D2).
    const native = nativeLine(req);
    const slash = native ? [] : ['--disable-slash-commands'];
    const flags = ['--output-format', 'stream-json'];
    if (req.model) flags.push('--model', req.model);
    // Antigravity model slugs carry the effort ("gemini-4-argon-high", "gemini-4-neon-xhigh"); only pass --effort for bare slugs.
    if (req.effort && geminiEffortFlag(req.model, this.models)) flags.push('--effort', req.effort);
    if (req.jsonSchema) flags.push('--json-schema', JSON.stringify(req.jsonSchema));

    // Print mode can't ask for permission: anything that would prompt is denied. The default mode writes files
    // without asking, so read-only runs add explicit deny rules.
    if (autonomy === 'readonly') flags.push('--settings', READONLY_SETTINGS, ...slash);
    else if (autonomy === 'auto') flags.push('--dangerously-skip-permissions', '--sandbox', ...slash);
    else flags.push('--dangerously-skip-permissions', ...slash);
    // Reading outside the workspace ("~/Downloads/prototype.html" from the CEO) needed --add-dir in plan mode, so
    // read-only runs keep it; the deny rules still cover writes there. The other modes approve everything anyway,
    // and there --add-dir would widen the sandbox for writes.
    const dirs = outermost([...((req.sessionId && this.extraDirs.get(req.sessionId)) || []), ...outsideDirs(req.prompt, req.cwd)]);
    if (autonomy === 'readonly') for (const d of dirs) flags.push('--add-dir', d);

    const s = new GeminiStream(req.cwd, onEvent, !!req.sessionId);
    const once = (prompt: string, conversation?: string) => {
      s.result = undefined;
      s.firstStep = undefined;
      const args = ['-p', fitPrompt(prompt), ...flags, ...(conversation ? ['--conversation', conversation] : [])];
      return runJsonl(path, args, { cwd: req.cwd, signal, log: this.log }, (line) => s.handle(tryParseJson(line)));
    };
    // `/usage` is answered by agy itself and belongs to no conversation.
    const quota = req.native?.name === 'usage';
    let res = await once(native ?? briefed(req, turnText(req.turn ?? req.prompt, { readonly: hint })), quota ? undefined : req.sessionId);
    // Text, tools and tokens of every attempt add up to one reply.
    for (let retry = 1; !req.once && retry <= GLITCH_RETRIES && !res.aborted && s.conversationId && glitched(s, res); retry++) {
      this.log.info(`agy: the run ended without an answer (${truncate(failure(s, res), 120)}), resuming ${s.conversationId} (${retry}/${GLITCH_RETRIES})`);
      res = await once(turnText(prompts().glitchGemini, { readonly: hint }), s.conversationId);
    }
    const sessionId = s.conversationId ?? req.sessionId;
    if (sessionId && dirs.length) this.extraDirs.set(sessionId, dirs);
    if (res.aborted) return { ok: false, text: s.text, sessionId, error: t().cli.stopped, context: s.context };

    const r = s.result;
    const response = finalResponse(s);
    // Tab-separated lines: kept lined up.
    const text = s.text.trim() || (quota && response ? '```\n' + response + '\n```' : response);
    if (succeeded(s, res)) {
      return { ok: true, text, sessionId, structured: r?.structured_output ?? (req.jsonSchema ? tryParseJson(response) : undefined), usage: s.usage, context: s.context };
    }
    return { ok: false, text, sessionId, unsent: res.unsent, usage: s.usage, error: failure(s, res), context: s.context };
  }

  /**
   * Work that can ask questions, and all work that may change things, over `agy acp` (P01S17, P01S15C09): one process per
   * turn that resumes the tab's conversation, the same one print mode resumes for side questions. Nothing when it could
   * not be started as it should be and the CLI has not been told anything: print mode can still do the work.
   */
  private async runAcp(path: string, req: RunRequest, images: SessionImages, inbox: AcpInbox | undefined, ready: (ok: boolean) => void, signal: AbortSignal): Promise<RunOutcome | undefined> {
    const readonly = req.autonomy === 'readonly';
    let rules: ReadonlyRules | undefined;
    try {
      rules = readonly ? new ReadonlyRules() : undefined;
    } catch (e) {
      this.log.info(`agy: read-only work goes to print mode, no settings for ACP: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
    const dirs = outermost([...((req.sessionId && this.extraDirs.get(req.sessionId)) || []), ...outsideDirs(req.prompt, req.cwd)]);
    // As in print mode: reading outside the workspace takes --add-dir, and writes go as far as they did there (P01S15C09 D1).
    const access = readonly ? ['--cli_dir_name', READONLY_DIR, ...dirs.flatMap((d) => ['--add-dir', d])]
      : ['--dangerously-skip-permissions', ...(req.autonomy === 'auto' ? ['--sandbox'] : [])];
    const hint = readonly ? prompts().readonlyGemini(!!req.memberTool, req.memberTools?.filter(n => !n.endsWith('_member'))) : undefined;
    const members = req.memberTool && new GeminiMembers(req.memberTool, undefined, req.memberTools);
    let asked = false;
    /** The CLI has the prompt: whatever happens from then on, nothing is sent a second time. */
    let told = false;
    const ask = acceptsQuestions(req) ? req.askUser : undefined;
    try {
      const server = await members?.open().catch(() => undefined);
      let tools = false;
      const turn = (prompt: string, sessionId: string | undefined, emit: (e: AgentEvent) => void) => {
        rules?.starts();
        return runAcpTurn(
          {
            cli: 'agy',
            binary: path,
            args: ['acp', ...access],
            cwd: req.cwd,
            sessionId,
            prompt,
            greeted: async (init) => {
              const version = String(init?.agentInfo?.version ?? '');
              if (readonly && !atLeast(version, READONLY_ACP_SINCE)) return `agy ${version || '?'} may not keep read-only rules over ACP`;
              tools = !!init?.agentCapabilities?.mcpCapabilities?.http && !!server;
              return req.answering && !tools ? t().question.geminiUnavailable : undefined;
            },
            mcpServers: () => (tools ? [server!] : []),
            opened: (id) => {
              if (members) members.session = id;
              const why = rules?.ignored();
              if (!why) ready(tools);
              return why;
            },
            config: (options) => acpConfig(options, req.model, req.effort),
            // With changes allowed agy approves everything itself, so whatever it still asks about was never granted (P01S17 D8).
            policy: readonly ? refuseReadonly : refuseAll,
            ...(readonly && { askMode: 'default', mustAsk: new Set([...CHANGING, 'execute']), carryOn: prompts().carryOnGemini }),
            own: members,
            turnUsage: ACP_TURN_USAGE,
            askUser: ask && ((questions, send) => {
              asked = true;
              // "Which of the two?" needs both on screen before the answer.
              images.flush();
              return ask(questions, send);
            }),
            log: this.log,
            onSteerable: inbox?.use,
            timer: (u) => {
              const args = u.args ?? u.rawInput;
              return u.name === 'manage_task' && args?.Action === 'kill' ? 'cancels' : scheduled(u.name, args);
            },
          },
          emit,
          signal,
        );
      };
      const { window, ...first } = await turn(nativeLine(req) ?? briefed(req, turnText(req.turn ?? req.prompt, { readonly: hint })), req.sessionId, (e) => {
        if (e.kind === 'session') told = true;
        images.on(e);
      });
      if (!first.ok && !told && !signal.aborted && req.once) return { ...first, unsent: true };
      if (!first.ok && !told && !signal.aborted && req.autonomy !== 'full') {
        this.log.info(`agy: not started over ACP, using print mode: ${truncate(first.error ?? '', 200)}`);
        return undefined;
      }
      let out: RunOutcome = first;
      // The member card's context (P01S12): agy's own figure for the session, not an estimate from the tokens.
      let last = window;
      // A broken model reply or a cut stream: resume the conversation, as print mode does. Not after a stop or a quota.
      // After a question to the user or a teammate, a replacement turn could ask again or consume an unconfirmed answer.
      for (let retry = 1; !req.once && retry <= GLITCH_RETRIES && !asked && !members?.used && !out.ok && !signal.aborted && out.sessionId && MODEL_GLITCH.test(out.error ?? ''); retry++) {
        this.log.info(`agy: the ACP turn ended on ${truncate(out.error ?? '', 120)}, resuming ${out.sessionId} (${retry}/${GLITCH_RETRIES})`);
        let opened = false;
        const before = out;
        // The text of every attempt adds up to one reply: the next attempt starts a new paragraph.
        const { window: w, ...next } = await turn(turnText(prompts().glitchGemini, { readonly: hint }), out.sessionId, (e) => {
          if (e.kind === 'text' && !opened && before.text) e = { ...e, newBlock: true };
          if (e.kind === 'text') opened = true;
          images.on(e);
        });
        const usage = before.usage && next.usage ? { input: before.usage.input + next.usage.input, output: before.usage.output + next.usage.output, cached: (before.usage.cached ?? 0) + (next.usage.cached ?? 0) } : undefined;
        out = { ...next, text: [before.text, next.text].filter(Boolean).join('\n\n'), usage };
        last = w ?? last;
      }
      if (last) out.context = { used: last.used, limit: last.size };
      // Later read-only runs read those folders with --add-dir, whichever path named them.
      if (out.sessionId && dirs.length) this.extraDirs.set(out.sessionId, dirs);
      return out;
    } finally {
      members?.close();
    }
  }

  /**
   * The commands agy announces for a session in this folder (P01S16C02 D1), from one opened for that alone and closed
   * at once: no prompt, and it stays out of the conversation list (agy 1.6.1, seen live).
   */
  async listCommands(cwd: string): Promise<NativeCommand[]> {
    const path = await resolveBinary(this.binary());
    if (!path) throw new Error(t().cli.agyNotInstalled);
    const listed = await readAcpCommands({ binary: path, args: ['acp'], cwd, log: this.log, timeoutMs: LIST_TIMEOUT_MS });
    if (!listed) throw new Error(t().cli.noCommands('agy'));
    return listed.map((c) => ({ name: c.name, description: c.description, kind: geminiCommandKind(c.name, cwd) }));
  }

  /**
   * `/compact` on the conversation over ACP (P01S16C02 D2). It ends with end_turn either way, so it counts as done
   * only when nothing was said: an answer means agy took the line for a prompt. No tool is approved meanwhile.
   */
  async compact(req: { sessionId: string; cwd: string; model?: string }, signal: AbortSignal): Promise<CompactOutcome> {
    const path = (await resolveBinary(this.binary())) ?? this.binary();
    const out = await runAcpTurn(
      {
        cli: 'agy', binary: path, args: ['acp'], cwd: req.cwd, sessionId: req.sessionId, prompt: '/compact',
        config: (options) => acpConfig(options, req.model), policy: refuseAll, turnUsage: false, log: this.log, silent: true,
      },
      () => {},
      signal,
    );
    // agy's figure after it is that turn's tokens, not the context left: the member card waits for the next turn.
    return out.ok ? { ok: true } : { ok: false, error: out.text ? t().commands.notCompacted('Gemini', truncate(out.text, 300)) : out.error };
  }

  /** `/usage` is answered locally in print mode, without a model call. */
  async readLimits(): Promise<AgentLimits | undefined> {
    const path = await resolveBinary(this.binary());
    if (!path) return undefined;
    return parseAgyUsage(tryParseJson(await runText(path, ['-p', '/usage', '--output-format', 'json'], 30_000)));
  }

  /** `agy models`: "slug<TAB>Display name" per line. The Claude/GPT models there draw on another quota group. */
  async listModels(): Promise<string[]> {
    const path = await resolveBinary(this.binary());
    if (!path) return [];
    this.models = parseAgyModels(await runText(path, ['models'], 30_000));
    return this.models;
  }
}

/** A command of agy's own as the CEO typed it, without anything told along with it (P01S16C02 D2). */
function nativeLine(req: RunRequest): string | undefined {
  return req.native && `/${req.native.name}${req.native.args ? ' ' + req.native.args : ''}`;
}

/**
 * How the panel runs one of agy's commands (P01S16C02 D1). agy lists names and descriptions only, so a skill is known
 * by its folder under one of the two customization roots, the user's and the workspace's, a plugin's included.
 */
export function geminiCommandKind(name: string, cwd: string, home = homedir()): NativeCommandKind {
  const own = GEMINI_COMMANDS.get(name);
  if (own) return own;
  if (!/^[\w.-]+$/.test(name) || name.startsWith('.')) return 'builtin';
  const installed = [join(home, '.gemini', 'config'), join(cwd, '.agents')].some((root) => {
    if (existsSync(join(root, 'skills', name, 'SKILL.md'))) return true;
    let plugins: string[] = [];
    try {
      plugins = readdirSync(join(root, 'plugins'));
    } catch {
      return false;
    }
    return plugins.some((p) => existsSync(join(root, 'plugins', p, 'skills', name, 'SKILL.md')));
  });
  return installed ? 'prompt' : 'builtin';
}

/** "/…", "~/…" or "C:\…" up to the next space or bracket, also as a file:// link. */
const BARE_PATH = /(?<![\w.:/~-])(?:file:\/\/\/(?=[A-Za-z]:[\\/])|file:\/\/)?(~?\/[^\s"'`<>()[\]{}|*]+|[A-Za-z]:[\\/][^\s"'`<>()[\]{}|*]+)/g;
/** A whole path in backticks or in the double quotes of Windows' "Copy as path": this one may contain spaces. */
const QUOTED_PATH = /(["`])((?:~?\/|[A-Za-z]:[\\/])[^"`\n]*)\1/g;
const expand = (raw: string) => resolve(raw.startsWith('~') ? join(homedir(), raw.slice(1)) : raw);

/**
 * Routing, structured output and one-shot calls stay in print mode (P01S17 D2): `agy acp` has no --json-schema. So does
 * read-only work that can't ask anybody anything, such as a side question (P01S15C09 D2), and edits from the phone, as
 * before.
 */
function overAcp(req: RunRequest): boolean {
  if (req.ephemeral || req.noTools || req.jsonSchema || req.native?.name === 'usage') return false;
  if (req.autonomy === 'readonly') return acceptsQuestions(req) && !!(req.askUser || req.memberTool);
  return req.autonomy === 'full' || !req.fromPhone;
}

/** "1.6.4" or later. A version that can't be read is not. */
function atLeast(version: string, since: number[]): boolean {
  const have = /^(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number);
  const at = have?.findIndex((n, i) => n !== since[i]) ?? 0;
  return !!have && (at < 0 || have[at] > since[at]);
}

/**
 * The settings of read-only runs over ACP: the user's own, all rules included, with Harness's on top. Made anew for
 * each run, since the user may have changed theirs; the user's file is only read.
 */
class ReadonlyRules {
  private readonly dir = join(homedir(), '.gemini', 'antigravity-cli', READONLY_DIR);
  private logs = new Set<string>();

  /** Throws when the user's settings make no sense or the copy can't be written: agy would go by none of the rules. */
  constructor() {
    const own = join(dirname(this.dir), 'settings.json');
    const settings = existsSync(own) ? JSON.parse(readFileSync(own, 'utf8')) : {};
    const rules = isObject(settings) ? settings.permissions ?? {} : undefined;
    if (!isObject(rules)) throw new Error(`${own} is not as expected`);
    const permissions: Record<string, unknown> = { ...rules };
    for (const [kind, ours] of Object.entries(READONLY_RULES)) {
      const theirs = rules[kind] ?? [];
      if (!Array.isArray(theirs)) throw new Error(`${own}: permissions.${kind} is not a list`);
      permissions[kind] = [...theirs, ...ours];
    }
    const text = JSON.stringify({ ...settings, permissions }, null, 2);
    const file = join(this.dir, 'settings.json');
    if (existsSync(file) && readFileSync(file, 'utf8') === text) return;
    mkdirSync(this.dir, { recursive: true });
    // In one step: another read-only run may be starting and must not find half a file.
    const draft = `${file}.${randomUUID()}`;
    writeFileSync(draft, text);
    renameSync(draft, file);
  }

  /** Called right before agy starts. */
  starts(): void {
    this.logs = new Set(this.list());
  }

  /**
   * Why agy may not be going by these settings. It writes a log for each start to the folder it was given, and there says
   * when it could not read the settings, before `session/new` answers (1.6.4, seen live).
   */
  ignored(): string | undefined {
    const written = this.list().filter((name) => !this.logs.has(name));
    if (!written.length) return `agy did not use ${this.dir}`;
    const failed = written.some((name) => /Failed to load CLI settings/.test(readFileSync(join(this.dir, 'log', name), 'utf8')));
    return failed ? `agy could not read the settings in ${this.dir}` : undefined;
  }

  private list(): string[] {
    try {
      return readdirSync(join(this.dir, 'log'));
    } catch {
      return [];
    }
  }
}

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * The member's model and thought level as ACP config options (D7: a resumed session falls back to the account's
 * defaults). Model slugs carry the level ("gemini-4-argon-high"); ACP takes the model and the level apart.
 */
export function acpConfig(options: ConfigOption[], model?: string, effort?: string): [string, string][] {
  const values = (id: string) => (options.find((o) => o.id === id)?.options ?? []).flatMap((v: any) => (Array.isArray(v?.options) ? v.options : [v])).map((v: any) => String(v?.value ?? ''));
  const offered = (id: string) => options.some((o) => o.id === id);
  let base = model;
  let level: string | undefined = effort;
  if (model) {
    const suffix = values('thought_level').find((l) => l && model.endsWith(`-${l}`)) ?? LEVEL_IN_SLUG.exec(model)?.[1];
    if (suffix && model.length > suffix.length + 1) {
      base = model.slice(0, -(suffix.length + 1));
      level = suffix;
    }
  }
  const out: [string, string][] = [];
  if (base && offered('model')) out.push(['model', base]);
  if (level && offered('thought_level')) out.push(['thought_level', level]);
  // Permissions follow the launch flags and Harness's answers; a mode left over from elsewhere must not change them.
  if (offered('mode')) out.push(['mode', 'default']);
  return out;
}

/**
 * Folders of the existing files and folders outside the workspace that a prompt names by absolute path,
 * "~/…" or a file:/// link. Prompts carry colleagues' messages too, with `ls /` output and the like.
 */
export function outsideDirs(text: string, cwd: string): string[] {
  const named: { at: number; raw: string }[] = [];
  // Quoted paths first, blanked out so the bare pass doesn't take the part before their first space for a path.
  // Quotes around something that is not one existing path (`cmp /a.png /b.png`) are left to the bare pass.
  const rest = text.replace(QUOTED_PATH, (whole: string, _quote: string, path: string, at: number) => {
    if (!existsSync(expand(path))) return whole;
    named.push({ at, raw: path });
    return ' '.repeat(whole.length);
  });
  for (const m of rest.matchAll(BARE_PATH)) named.push({ at: m.index, raw: m[1].replace(/[.,;:!?]+$/, '') });

  const dirs: string[] = [];
  for (const { raw } of named.sort((a, b) => a.at - b.at)) {
    const path = expand(raw);
    if (isInside(path, cwd)) continue;
    try {
      const dir = statSync(path).isDirectory() ? path : dirname(path);
      if (!tooBroad(dir)) dirs.push(dir);
    } catch {
      /* not a path, or gone */
    }
  }
  return outermost(dirs);
}

/** "/etc" or "C:\Windows", the home folder and its parents, dot-folders in it (~/.ssh, ~/.config), system trees. */
function tooBroad(dir: string): boolean {
  const home = homedir();
  const depth = relative(parse(dir).root, dir).split(sep).filter(Boolean).length;
  if (depth < 2 || isInside(home, dir)) return true;
  if (isInside(dir, home) && relative(home, dir).startsWith('.')) return true;
  // Windows keeps in AppData what dot-folders hold elsewhere (settings, tokens, browser profiles). Its Temp folder is fine.
  if (isInside(dir, join(home, 'AppData')) && !isInside(dir, tmpdir())) return true;
  const system = sep === '/' ? ['/dev', '/proc', '/sys', '/run'] : [process.env.SystemRoot ?? 'C:\\Windows'];
  return system.some((d) => isInside(dir, d));
}

/** Each folder once, without those inside another listed one; the latest mentions win the cap. */
function outermost(dirs: string[]): string[] {
  // One spelling per folder: on Windows "H:\docs" and "h:\docs" are the same place, and each would count as inside the other.
  const unique = dirs.filter((d, i) => dirs.findIndex((o) => relative(o, d) === '') === i);
  return unique.filter((d) => !unique.some((o) => o !== d && isInside(d, o))).slice(-MAX_EXTRA_DIRS);
}

function isInside(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function parseAgyModels(out: string): string[] {
  return out
    .split('\n')
    .map((l) => l.split('\t')[0].trim())
    .filter((slug) => /^gemini-[\w.-]+$/.test(slug));
}

/**
 * `agy -p /usage --output-format json`: quota per model group, each with a weekly and a 5-hour bucket.
 * We run Gemini models, so their group is the one that matters.
 */
export function parseAgyUsage(r: any): AgentLimits | undefined {
  const groups: any[] = r?.command?.data?.groups ?? [];
  const group = groups.find((g) => g?.buckets?.some((b: any) => String(b?.id).startsWith('gemini'))) ?? groups.find((g) => /gemini/i.test(g?.name));
  const out: AgentLimits = { updatedAt: Date.now() };
  for (const b of group?.buckets ?? []) {
    if (typeof b?.remaining_fraction !== 'number') continue;
    const reset = Date.parse(b.reset_time);
    const win: LimitWindow = { usedPercent: (1 - b.remaining_fraction) * 100, resetsAt: Number.isNaN(reset) ? undefined : Math.floor(reset / 1000) };
    if (b.window === '5h') out.fiveHour = win;
    else if (b.window === 'weekly') out.weekly = win;
  }
  return out.fiveHour || out.weekly ? out : undefined;
}

/**
 * agy doesn't say which file its image generator wrote (1.5.31, seen live): the picture lands at the top level of the
 * conversation's folder, while what the agent viewed, drafted or was sent stays in subfolders. Only files that appear
 * or change during the run count, so a resumed conversation's earlier pictures don't come back.
 */
class SessionImages {
  private readonly known: Map<string, string>;
  private readonly running = new Set<string>();
  private finished = false;

  constructor(
    private conversation: string | undefined,
    private readonly emit: (e: AgentEvent) => void,
  ) {
    this.known = new Map(this.list());
  }

  /** The run's events, with a picture placed before whatever the agent does after its tools. */
  readonly on = (e: AgentEvent): void => {
    if (e.kind === 'session') this.conversation = e.id;
    // The agent only goes on once its tools have answered: until then a file may be half written.
    if ((e.kind === 'text' || e.kind === 'tool') && this.finished && !this.running.size) this.flush();
    if (e.kind === 'tool') this.running.add(e.id);
    if (e.kind === 'tool_done') {
      this.running.delete(e.id);
      this.finished = true;
    }
    this.emit(e);
  };

  flush(): void {
    this.finished = false;
    for (const [path, version] of this.list()) {
      if (this.known.get(path) === version) continue;
      this.known.set(path, version);
      this.emit({ kind: 'image', path });
    }
  }

  private list(): [string, string][] {
    if (!this.conversation) return [];
    const dir = join(homedir(), '.gemini', 'antigravity-cli', 'brain', this.conversation);
    try {
      return readdirSync(dir)
        .filter((name) => IMAGE_FILE.test(name))
        .map((name) => ({ path: join(dir, name), info: statSync(join(dir, name)) }))
        .filter(({ info }) => info.isFile())
        .sort((a, b) => a.info.mtimeMs - b.info.mtimeMs)
        .map(({ path, info }) => [path, `${info.mtimeMs}:${info.size}`]);
    } catch {
      // No pictures yet, or a later agy keeps them elsewhere: a path in the reply still shows its picture.
      return [];
    }
  }
}

class GeminiStream {
  conversationId?: string;
  result?: any;
  usage?: Usage;
  text = '';
  /** The first step of the current attempt: steps before it belong to earlier runs of the conversation. */
  firstStep?: number;
  private lastTextStep = -1;
  private tools = new Set<string>();
  /** This run's model calls. The result's usage covers the whole conversation, earlier runs included. */
  private steps?: Usage;
  /** From the latest model call (P01S12 T2): agy gives no context figure and no window. */
  context?: ContextUsage;
  private readonly timers: TurnTimers;
  /** When the last timer was over, and when those went off whose notice to the model is still to come, if that is known. */
  private released = 0;
  private readonly fired: (number | undefined)[] = [];
  /** A repeating job was set: its notices look like the others', so none can be told from another any more. */
  private repeats = false;

  constructor(
    private readonly cwd: string,
    private readonly emit: (e: AgentEvent) => void,
    private readonly resumed: boolean,
  ) {
    this.timers = new TurnTimers(emit);
  }

  handle(ev: any): void {
    if (!ev || typeof ev !== 'object') return;
    const body = ev[ev.event] ?? {};
    const conv = ev.conversation_id ?? body.conversation_id;
    if (conv && conv !== this.conversationId) {
      this.conversationId = conv;
      this.emit({ kind: 'session', id: conv });
    }

    if (ev.event === 'init') {
      if (body.model) this.emit({ kind: 'model', model: body.model });
    } else if (ev.event === 'step_update') {
      this.step(body);
    } else if (ev.event === 'result') {
      this.result = body;
      const usage = this.steps ?? (this.resumed || !body.usage ? undefined : toUsage(body.usage));
      if (usage) {
        this.usage = usage;
        this.emit({ kind: 'usage', usage });
      }
    }
  }

  private step(b: any): void {
    const id = `step-${b.step_index}`;
    if (typeof b.step_index === 'number' && (this.firstStep === undefined || b.step_index < this.firstStep)) this.firstStep = b.step_index;
    if (b.usage && b.state === 'DONE') {
      const u = toUsage(b.usage);
      this.steps = { input: (this.steps?.input ?? 0) + u.input, output: (this.steps?.output ?? 0) + u.output, cached: (this.steps?.cached ?? 0) + (u.cached ?? 0) };
      this.context = { used: u.input + u.output, estimated: true };
    }
    if (b.step_type === 'agent_response' && typeof b.text_delta === 'string' && b.text_delta) {
      const newBlock = b.step_index !== this.lastTextStep && this.text.trim().length > 0;
      // Don't open the answer with a bare "\n" (steps end with one).
      const delta = this.text || b.text_delta.trim() ? b.text_delta : '';
      if (!delta) return;
      this.text += (newBlock ? '\n\n' : '') + delta;
      this.lastTextStep = b.step_index;
      this.emit({ kind: 'text', delta, newBlock });
    } else if (b.step_type === 'tool') {
      if (!this.tools.has(id)) {
        this.tools.add(id);
        const name = b.tool_name ?? b.tool_info?.name ?? 'tool';
        const set = scheduled(name, b.tool_info?.parameters);
        this.emit({ kind: 'tool', id, name, detail: set ? set.description : describe(b.tool_info?.parameters, this.cwd) });
        if (set) {
          // Set, the tool has done its part: what goes on is the timer.
          this.emit({ kind: 'tool_done', id, ok: true });
          this.repeats ||= set.timer.kind === 'cron';
          this.timers.set(id, this.heldBack ? { ...set.timer, dueAt: undefined } : set.timer, set.description);
        }
      }
      if (!b.state || b.state === 'ACTIVE') return;
      if (this.timers.has(id)) this.timerOver(id, b);
      else this.emit({ kind: 'tool_done', id, ok: b.state === 'DONE' });
    } else if (b.step_type === 'system_message') {
      // The notice that woke the model: what it says from here on is about that timer.
      const at = this.fired.shift();
      if (at && !this.repeats) this.emit({ kind: 'wake', at });
    }
  }

  private get heldBack(): boolean {
    return Date.now() - this.released < HELD_BACK_MS;
  }

  private timerOver(id: string, b: any): void {
    const seconds = Number(b.tool_info?.parameters?.DurationSeconds);
    const ok = b.state === 'DONE';
    // It says how long it ran, less than it was set for when cancelled, and of a job that it was ("Cron schedule
    // cancelled after 0 iterations.").
    const went = ok && (seconds ? !(Number(b.duration_seconds) < seconds) : !/\bcancell?ed\b/i.test(String(b.tool_info?.output ?? '')));
    this.timers.end(id, went ? 'completed' : ok ? 'stopped' : 'failed');
    if (!ok) this.emit({ kind: 'tool_done', id, ok });
    // Of a repeating job only the end is heard, not when it went off.
    if (went && seconds) {
      if (this.heldBack) this.fired.unshift(undefined);
      else this.fired.push(Date.now());
    }
    this.released = Date.now();
  }
}

/** The timer agy's `schedule` tool sets (P01S31 D8): once after some seconds, or a job on a schedule, whose first time it doesn't tell. */
function scheduled(name: unknown, args: any): { timer: TaskTimer; description?: string } | undefined {
  if (name !== 'schedule') return undefined;
  const seconds = Number(args?.DurationSeconds);
  const cron = args?.CronExpression;
  const description = line(args?.Prompt);
  if (seconds > 0) return { timer: { kind: 'wakeup', dueAt: Date.now() + seconds * 1000 }, description };
  return typeof cron === 'string' && cron ? { timer: { kind: 'cron', cron, recurring: true }, description } : undefined;
}

function finalResponse(s: GeminiStream): string {
  return typeof s.result?.response === 'string' ? s.result.response.trim() : '';
}

/**
 * The result event describes the whole conversation, not this run (agy 1.4.12, verified live): once any
 * earlier turn hit an error, every later run reports `status: "ERROR"`, that old `error` and
 * `finished_reason: "error"`, even when it answered fine. A run that really ends on a failure exits with
 * code 3 and prints `AGY_ERROR: {...}` on stderr (agy ≥ 1.2.10), so the exit code is what we trust.
 */
function succeeded(s: GeminiStream, res: JsonlRun): boolean {
  return !!(s.text.trim() || finalResponse(s)) && (res.code === 0 || s.result?.status === 'SUCCESS');
}

/** A run that failed on a broken model reply or a cut stream, or on an error we can't see: worth resuming once more. */
function glitched(s: GeminiStream, res: JsonlRun): boolean {
  if (succeeded(s, res) || res.code === 0) return false;
  const e = agyError(res.stderr);
  return (!!e && stale(e, s)) || MODEL_GLITCH.test(failure(s, res));
}

function failure(s: GeminiStream, res: JsonlRun): string {
  const r = s.result;
  const e = agyError(res.stderr);
  // An old error says nothing about this run, and an old "quota reached" would bench Gemini for days.
  if (e && stale(e, s)) return t().cli.noAnswer('agy');
  const denied: string[] = (r?.denied_actions ?? []).map((d: any) => d.display_name ?? d.action).filter(Boolean);
  const stderr = res.stderr
    .trim()
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('AGY_ERROR:'))
    .slice(-2)
    .join('\n');
  const reported = res.code === 0 ? undefined : e?.short_error || (typeof r?.error === 'string' ? r.error : r?.error?.message);
  return (
    reported ||
    (denied.length ? t().cli.denied(denied.join(', ')) : '') ||
    stderr ||
    (res.code === 0 ? t().cli.noAnswer('agy') : r ? `agy: ${r.status ?? t().cli.emptyReply}` : t().cli.exited('agy', res.code))
  );
}

interface AgyError {
  short_error?: string;
  retryable?: boolean;
  /** "<uuid>-<step index>": the step that failed. */
  error_id?: string;
}

/** The `AGY_ERROR: {...}` line agy prints on stderr when a turn ends on an agent or model failure. */
export function agyError(stderr: string): AgyError | undefined {
  const line = stderr
    .split('\n')
    .reverse()
    .find((l) => l.startsWith('AGY_ERROR:'));
  const e = line ? tryParseJson(line.slice('AGY_ERROR:'.length).trim()) : undefined;
  return e && typeof e === 'object' ? e : undefined;
}

/** The error happened at a step before this run started: agy repeats the conversation's last error. */
function stale(e: AgyError, s: GeminiStream): boolean {
  const step = Number(/-(\d+)$/.exec(e.error_id ?? '')?.[1] ?? NaN);
  return s.firstStep !== undefined && step < s.firstStep;
}

function toUsage(u: any): Usage {
  const [input, output, thinking, cached] = [u.input_tokens, u.output_tokens, u.thinking_tokens, u.cache_read_tokens].map((n) => Number(n) || 0);
  // Older agy counted thoughts apart from the output, so its total added them on top (30126 + 189 + 142 = 30457).
  // agy 1.6.1 counts them in the output: 32405 input, 667 output with 221 thoughts, a total of 33072.
  const apart = thinking > 0 && [input, input + cached].some((base) => base + output + thinking === Number(u.total_tokens));
  return { input: input + cached, output: output + (apart ? thinking : 0), cached };
}

function describe(params: any, cwd: string): string | undefined {
  if (!params || typeof params !== 'object') return undefined;
  const path = params.AbsolutePath ?? params.TargetFile ?? params.FilePath ?? params.Path ?? params.DirectoryPath;
  if (typeof path === 'string') return shortPath(path, cwd);
  const cmd = params.CommandLine ?? params.Command ?? params.Query ?? params.Url ?? params.Pattern;
  if (typeof cmd === 'string') return truncate(cmd, 140);
  return truncate(JSON.stringify(params), 140);
}

function fitPrompt(prompt: string): string {
  if (Buffer.byteLength(prompt) <= MAX_PROMPT_BYTES) return prompt;
  // Keep the end: the actual task is last, older chat context comes first.
  let tail = prompt.slice(-Math.floor(MAX_PROMPT_BYTES / 3));
  while (Buffer.byteLength(tail) > MAX_PROMPT_BYTES - 200) tail = tail.slice(1000);
  return `${prompts().contextCut}\n${tail}`;
}
