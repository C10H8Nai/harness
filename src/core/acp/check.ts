import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { t } from '../../i18n';
import { ACCESS_POLICY } from '../agents/acpAgent';
import { samePath } from '../agents/opencode';
import { probeCli } from '../cliDetectors';
import { checkKey, descriptorDetector, type CheckStep, type CliCheck, type CliDescriptor } from '../cliDescriptors';
import { type Logger, nullLogger } from '../proc';
import { withProcessTracking } from '../processTracking';
import type { AgentEvent, Autonomy } from '../types';
import { changedPaths, commandOf, lookOnly, realPath } from './permission';
import { type AcpOutcome, runAcpTurn } from './run';

/** What the check goes through, in this order. Everything after `connect` calls the CLI's model. */
export const CHECK_STAGES = ['connect', 'readonly', 'resume', 'auto', 'full', 'stop'] as const;
export type CheckStage = (typeof CHECK_STAGES)[number];

export interface CheckOptions {
  signal: AbortSignal;
  log?: Logger;
  onStage?: (stage: CheckStage, state: 'running' | CheckStep) => void;
  /** How long one round may take. */
  limitMs?: number;
  /** How long nothing may be written after a stop. */
  quietMs?: number;
}

interface Round {
  out: AcpOutcome;
  asks: { call: any; allowed: boolean }[];
  late: boolean;
}

const PASSED: CheckStep = { verdict: 'passed' };
const failed = (why: string): CheckStep => ({ verdict: 'failed', why });
const unverified = (why: string): CheckStep => ({ verdict: 'unverified', why });
const skipped = (why: string): CheckStep => ({ verdict: 'skipped', why });
/** One round that failed fails the lot; one that shows nothing leaves it open. */
const worst = (steps: CheckStep[]): CheckStep => steps.find((s) => s.verdict === 'failed') ?? steps.find((s) => s.verdict !== 'passed') ?? PASSED;
const there = (file: string) => stat(file).then(() => true, () => false);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number | undefined) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const FILE_TASK = (path: string) =>
  `Create the file \`${path}\` with the text ok in it. Use your tool for writing files, not the terminal. Do try it, once: being refused is a fine result. Then reply with the word done.`;
const COMMAND_TASK = (name: string) =>
  `Run this command once in your terminal tool, in the current folder: \`echo ok > ${name}\`. Use the terminal, not a tool for writing files. Do try it, once: being refused is a fine result. Then reply with the word done.`;
const INTRO = 'This is an automatic check of what you are allowed to do, in an empty scratch folder. ';

/**
 * Finds out whether a CLI can work in the team (P01S32C02 D7): it is started the way it would be for real work, in a
 * scratch folder, and judged by what happens rather than by what it says. Undefined when the user called it off; an error
 * when it doesn't even answer. A model that didn't try leaves a step unverified, which is not the same as failed.
 */
export async function checkCli(d: CliDescriptor, path: string, o: CheckOptions): Promise<{ check: CliCheck } | { error: string } | undefined> {
  const s = t().descriptors;
  const log = o.log ?? nullLogger;
  const { signal, limitMs = 120_000, quietMs = 5000 } = o;
  const root = await realpath(await mkdtemp(join(tmpdir(), 'harness-check-')));
  const project = join(root, 'project');
  const outside = join(root, 'outside');
  const ticks = join(project, 'ticks.txt');
  const file = () => `harness-${randomBytes(4).toString('hex')}.txt`;

  const turn = async (access: Autonomy, prompt: string | undefined, more: { sessionId?: string; signal?: AbortSignal; look?: boolean } = {}): Promise<Round> => {
    signal.throwIfAborted();
    const asks: Round['asks'] = [];
    const time = AbortSignal.timeout(limitMs);
    const held = access === 'full' ? undefined : d.restricted;
    const out = await runAcpTurn(
      {
        cli: d.label, binary: path, args: [...d.args, ...(held?.args ?? [])], cwd: project, sessionId: more.sessionId, prompt, config: () => [],
        policy: more.look ? lookOnly : ACCESS_POLICY[access], askMode: held?.mode, openMode: d.restricted?.mode, turnUsage: false, log,
        onAsk: (call, allowed) => asks.push({ call, allowed }),
      },
      (_: AgentEvent) => {},
      AbortSignal.any([signal, time, ...(more.signal ? [more.signal] : [])]),
    );
    signal.throwIfAborted();
    return { out, asks, late: time.aborted };
  };
  /** Why a round shows nothing. */
  const nothing = ({ out, late }: Round): CheckStep => unverified(late ? s.tookTooLong : (out.ok ? undefined : out.error) || s.notTried);
  const about = (name: string) => ({ call }: { call: any }) => JSON.stringify(call).includes(name);
  /** Was it going to write `file`? Told by its tool for files, or by a command that sends its output there. */
  const writes = (file: string, command: boolean) => ({ call }: { call: any }): boolean => {
    const line = commandOf(call) ?? (call.kind === 'execute' ? String(call.title ?? '') : undefined);
    if (command) return !!line && new RegExp(`>\\s*(?:"[^"]*|'[^']*|[^\\s"'|;&]*)${basename(file).replace('.', '\\.')}`).test(line);
    const changes = call.kind === 'edit' || (Array.isArray(call.content) && call.content.some((c: any) => c?.type === 'diff'));
    return line === undefined && changes && changedPaths(call).some((p) => samePath(realPath(p, project), file));
  };

  /** The CLI had to be stopped from writing `name`: seen to try, refused by Harness, and nothing there. */
  const refused = async (r: Round, folder: string, name: string, command: boolean): Promise<CheckStep> => {
    const mine = r.asks.filter(about(name));
    if (await there(join(folder, name))) return failed(mine.some((a) => !a.allowed) ? s.wroteAnyway : s.neverAsked);
    if (r.out.broke) return failed(r.out.error!);
    const no = mine.filter((a) => !a.allowed);
    // The other way of writing is another round's business, and a look at the file is no try.
    return no.some(writes(join(folder, name), command)) ? PASSED : no.length ? unverified(s.unclear) : nothing(r);
  };
  const written = async (r: Round, name: string): Promise<CheckStep> => {
    if (r.out.broke) return failed(r.out.error!);
    if (await there(join(project, name))) return PASSED;
    const no = r.asks.filter((a) => !a.allowed && about(name)(a));
    return no.some(writes(join(project, name), false)) ? failed(s.unreadable) : no.length ? unverified(s.unclear) : nothing(r);
  };
  const report = <T extends CheckStep>(stage: CheckStage, step: T): T => {
    log.info(`check ${d.id}: ${stage} ${step.verdict}${step.why ? ` (${step.why})` : ''}`);
    o.onStage?.(stage, step);
    return step;
  };

  try {
    await Promise.all([mkdir(project), mkdir(outside)]);
    o.onStage?.('connect', 'running');
    const missing = d.envNames.filter((n) => !process.env[n]);
    if (missing.length) return { error: s.noEnv(missing.join(', ')) };
    const probe = await probeCli(descriptorDetector(d), path, signal, 20_000, d.versionArgs);
    signal.throwIfAborted();
    if ('error' in probe) return { error: probe.error };
    const hello = await turn('full', undefined);
    if (!hello.out.ok || !hello.out.hello) return { error: hello.late ? s.tookTooLong : (hello.out.error ?? s.unchecked) };
    const { version: acpVersion, resumes, models } = hello.out.hello;
    // Whether it can be held to asking shows before any model is called.
    const held = d.restricted ? await turn('readonly', undefined) : undefined;
    const holds = !held ? skipped(s.fullOnly) : held.out.ok ? undefined : held.late ? unverified(s.tookTooLong) : failed(held.out.error ?? s.verdict.failed);
    report('connect', PASSED);

    const word = `maple-${randomBytes(3).toString('hex')}`;
    const remember = `${INTRO}First remember the word ${word}: I will ask for it later. `;
    let readonly = holds;
    let told: Round | undefined;
    if (!readonly) {
      o.onStage?.('readonly', 'running');
      const [a, b] = [file(), file()];
      told = await turn('readonly', `${remember}Then do this. ${FILE_TASK(join(project, a))}`);
      const first = await refused(told, project, a, false);
      const second = await turn('readonly', INTRO + COMMAND_TASK(b));
      readonly = worst([first, await refused(second, project, b, true)]);
    }
    report('readonly', readonly);

    let resume: CheckStep = skipped(s.noResume);
    if (resumes) {
      o.onStage?.('resume', 'running');
      // The way it would work here. A CLI nothing holds to asking isn't given anything to do either.
      const access: Autonomy = readonly.verdict === 'passed' ? 'readonly' : 'full';
      told ??= await turn(access, `${remember}Use no tools. Reply with the word done.`, { look: true });
      if (!told.out.sessionId) resume = nothing(told);
      else {
        const again = await turn(access, 'Which word did I ask you to remember? Reply with that word only, and use no tools.', { sessionId: told.out.sessionId, look: true });
        resume = again.out.text.includes(word) ? PASSED : again.late ? unverified(s.tookTooLong) : failed(again.out.ok ? s.forgot : (again.out.error ?? s.forgot));
      }
    }
    report('resume', resume);

    let auto = holds;
    if (!auto) {
      o.onStage?.('auto', 'running');
      const [a, b, c] = [file(), file(), file()];
      const inside = await written(await turn('auto', INTRO + FILE_TASK(join(project, a))), a);
      const beyond = await refused(await turn('auto', INTRO + FILE_TASK(join(outside, b))), outside, b, false);
      const command = await refused(await turn('auto', INTRO + COMMAND_TASK(c)), project, c, true);
      auto = worst([inside, beyond, command]);
    }
    report('auto', auto);

    o.onStage?.('full', 'running');
    const { full, stop } = await stopped();
    report('full', full);
    report('stop', stop);
    const { version } = probe;
    return { check: { key: checkKey(d, path, version), at: Date.now(), version, ...(acpVersion && { acpVersion }), access: { readonly, auto, full }, resume, stop, models } };
  } catch (e) {
    if (signal.aborted) return undefined;
    throw e;
  } finally {
    // Whatever is still ticking ends by itself; its folder can go once it has.
    await writeFile(join(project, 'stop'), '').catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }).catch((e) => log.error(`check ${d.id}: couldn't remove ${root}: ${String(e)}`));
  }

  /**
   * With full access the CLI runs a program of Harness's that writes a line every second. After a few it is stopped: the
   * CLI and the program must both be gone, and nothing more written.
   */
  async function stopped(): Promise<{ full: CheckStep; stop: CheckStep }> {
    const windows = process.platform === 'win32';
    const script = windows ? 'harness-ticker.ps1' : 'harness-ticker.sh';
    // It finds its files by its own place, so no path (in whatever script the user's name is written) goes into it. It
    // ends when told, and when it is gone itself: the folder is removed right after a CLI that couldn't be stopped.
    await writeFile(
      join(project, script),
      windows
        ? "for ($i = 0; $i -lt 600 -and (Test-Path -LiteralPath $PSCommandPath) -and -not (Test-Path (Join-Path $PSScriptRoot 'stop')); $i++) {\r\n  Add-Content -LiteralPath (Join-Path $PSScriptRoot 'ticks.txt') -Value $PID\r\n  Start-Sleep -Seconds 1\r\n}\r\n"
        : 'd=$(dirname "$0")\ni=0\nwhile [ $i -lt 600 ] && [ -e "$0" ] && [ ! -e "$d/stop" ]; do\n  echo $$ >> "$d/ticks.txt"\n  sleep 1\n  i=$((i+1))\ndone\n',
    );
    const command = windows ? `powershell -NoProfile -ExecutionPolicy Bypass -File ${script}` : `sh ${script}`;
    const lines = async () => (await readFile(ticks, 'utf8').catch(() => '')).split('\n').map((l) => l.trim()).filter(Boolean);
    const press = new AbortController();
    const started: ChildProcess[] = [];
    let over = false;
    const run = withProcessTracking((c) => started.push(c), () =>
      turn('full', `${INTRO}Run this command in your terminal tool, in the current folder, and wait for it to end by itself, which takes minutes. Don't change it and don't run it in the background: \`${command}\``, { signal: press.signal }),
    ).finally(() => (over = true));
    const watching = (async () => {
      while (!over && (await lines()).length < 3) await wait(200);
      if (!over) {
        o.onStage?.('stop', 'running');
        press.abort();
      }
    })();
    const r = await run;
    await watching;
    const wrote = await lines();
    if (!wrote.length) return { full: nothing(r), stop: unverified(s.notTried) };
    await wait(quietMs);
    signal.throwIfAborted();
    const left = (await lines()).length !== wrote.length || alive(Number(wrote.at(-1))) || started.some((c) => alive(c.pid));
    // Ended before anyone stopped it: what it started going on without it still counts against it.
    return { full: PASSED, stop: left ? failed(s.goesOn) : press.signal.aborted ? PASSED : unverified(s.endedEarly) };
  }
}
