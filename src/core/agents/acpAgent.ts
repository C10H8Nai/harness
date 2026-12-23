import { t } from '../../i18n';
import { allowAsked, editsInside, lookOnly, type PermissionPolicy } from '../acp/permission';
import { runAcpTurn, type ConfigOption, optionFor, optionValues } from '../acp/run';
import { probeCli } from '../cliDetectors';
import { checkCalls, checkKey, descriptorDetector, type CheckStep, type CliCheck, type CliDescriptor } from '../cliDescriptors';
import { type Logger, nullLogger, resolveBinary } from '../proc';
import { prompts } from '../prompts';
import { briefed, turnText } from '../prompts/assemble';
import type { AgentAdapter, AgentEvent, AgentId, AgentLimits, AgentStatus, Autonomy, Barred, CliAccessView, RunOutcome, RunRequest } from '../types';
import { OPENCODE_IDLE_SECONDS, OPENCODE_MAX_SECONDS, seconds } from './opencode';
import { OpenCodeTimers } from './opencodeQuestions';

/** A member on a CLI descriptor, as its `harness.extraAgents` entry describes it. */
export interface AcpMember {
  /** The descriptor's id. */
  cli?: string;
  /** The CLI's file; empty: the descriptor's command. */
  path?: string;
  idleSeconds?: number;
  maxSeconds?: number;
}

/** What the host knows about CLIs, whoever runs them. */
export interface CliKnowledge {
  descriptor(id: string): CliDescriptor | undefined;
  /** The last check of this descriptor's CLI at this path, valid or not. */
  check(id: string, path: string): CliCheck | undefined;
  /** The CLI went against `access`: it isn't used that way until it has been checked again. */
  distrust(id: string, path: string, access: Autonomy, why: string): void;
}

/** How Harness answers the CLI's requests with each access (P01S32C02 D8). */
export const ACCESS_POLICY: Record<Autonomy, PermissionPolicy> = { readonly: lookOnly, auto: editsInside, full: allowAsked };

/**
 * Any CLI that speaks the Agent Client Protocol, as its descriptor says to start it: one process per turn. It works only
 * with the access its check passed, and only while it is the CLI that was checked.
 */
export class AcpAgentAdapter implements AgentAdapter {
  private found?: { path: string; version: string };
  /** The version the CLI gave when it was last started, once that isn't the one checked. */
  private moved?: string;

  constructor(
    readonly id: AgentId,
    private readonly member: () => AcpMember,
    private readonly known: CliKnowledge,
    private readonly log: Logger = nullLogger,
  ) {}

  private get cli(): string {
    return this.member().cli?.trim() ?? '';
  }

  async detect(): Promise<AgentStatus> {
    const { id } = this;
    const target = await this.target();
    this.found = undefined;
    if ('error' in target) return { id, installed: false, error: target.error };
    const { descriptor: d, path } = target;
    const probe = await probeCli(descriptorDetector(d), path, new AbortController().signal, 20_000, d.versionArgs);
    if ('error' in probe) return { id, installed: false, path, error: probe.error };
    this.found = { path, version: probe.version };
    this.moved = undefined;
    return { id, installed: true, version: probe.version, path };
  }

  /** The check that holds for the CLI as it is now, or why there is none. */
  private checked(): { check: CliCheck } | { stale: string } {
    const s = t().descriptors;
    const d = this.known.descriptor(this.cli);
    if (!d) return { stale: s.missing(this.cli) };
    if (!this.found) return { stale: s.unchecked };
    const { path, version } = this.found;
    const check = this.known.check(d.id, path);
    if (!check) return { stale: s.unchecked };
    if (check.version !== version) return { stale: s.newVersion(check.version, version) };
    if (this.moved !== undefined) return { stale: s.newVersion(check.acpVersion ?? check.version, this.moved) };
    return check.key === checkKey(d, path, version) ? { check } : { stale: s.changed };
  }

  barred(access: Autonomy): Barred | undefined {
    const c = this.checked();
    // Without a descriptor there is nothing to check.
    const d = this.known.descriptor(this.cli);
    const recheck = d && { recheck: checkCalls(d) };
    if ('stale' in c) return { why: c.stale, ...recheck };
    if (c.check.stop.verdict !== 'passed') return { why: c.check.stop.why ?? t().descriptors.noStop, ...recheck };
    const step = c.check.access[access];
    return step.verdict === 'passed' ? undefined : { why: explain(step)!, ...(step.verdict !== 'skipped' && recheck) };
  }

  /** What a check of this member's CLI starts, or why there is nothing to start. */
  async target(): Promise<{ descriptor: CliDescriptor; path: string } | { error: string }> {
    const descriptor = this.known.descriptor(this.cli);
    if (!descriptor) return { error: t().descriptors.missing(this.cli) };
    const wanted = this.member().path?.trim() || descriptor.command;
    const path = await resolveBinary(wanted);
    return path ? { descriptor, path } : { error: t().cli.notFound(wanted) };
  }

  /** Only a CLI seen to remember is trusted to: going on with a session that forgot would lose the chat unnoticed. */
  forgets(): boolean {
    const c = this.checked();
    return !('check' in c) || c.check.resume.verdict !== 'passed';
  }

  /** What the member's card tells about it. */
  view(): CliAccessView {
    const c = this.checked();
    const d = this.known.descriptor(this.cli);
    const calls = d && { calls: checkCalls(d) };
    if ('stale' in c) return { stale: c.stale, ...calls };
    const { access, resume, stop } = c.check;
    return { access, resumes: resume.verdict === 'passed', ...(stop.verdict !== 'passed' && { stop: stop.why ?? t().descriptors.noStop }), ...calls };
  }

  async run(req: RunRequest, onEvent: (e: AgentEvent) => void, signal: AbortSignal): Promise<RunOutcome> {
    const { autonomy } = req;
    // Nothing here loses the session: one that can't be resumed is kept and the error shown (D10).
    const refuse = (error: string): RunOutcome => ({ ok: false, text: '', sessionId: req.sessionId, error, sessionLost: false });
    const why = this.barred(autonomy)?.why;
    const d = this.known.descriptor(this.cli);
    const now = this.checked();
    if (why || !d || !this.found || !('check' in now)) return refuse(t().descriptors.cannot(d?.label ?? this.cli, t().composer.autonomy[autonomy].label, why ?? t().descriptors.unchecked));
    const { path } = this.found;
    const { check } = now;
    const held = autonomy === 'full' ? undefined : d.restricted;

    const m = this.member();
    const idle = seconds(m.idleSeconds, OPENCODE_IDLE_SECONDS);
    const max = seconds(m.maxSeconds, OPENCODE_MAX_SECONDS);
    const ac = new AbortController();
    const stop = () => ac.abort();
    if (signal.aborted) ac.abort();
    else signal.addEventListener('abort', stop, { once: true });
    let expired: string | undefined;
    const timers = new OpenCodeTimers(idle, max, (limit) => {
      expired ??= limit === 'idle' ? t().cli.idleTimeout(idle) : t().cli.maxTimeout(max);
      ac.abort();
    });
    timers.event();
    // Is it still the CLI that was checked (D11)? The file is asked while it starts, so that this costs no time; the
    // version given in the handshake needn't move with the file's.
    const latest = probeCli(descriptorDetector(d), path, ac.signal, 20_000, d.versionArgs).catch((e: unknown) => ({ error: String(e) }));
    try {
      const { window, hello: _, login: __, broke, ...out } = await runAcpTurn(
        {
          cli: d.label,
          binary: path,
          args: [...d.args, ...(held?.args ?? [])],
          cwd: req.cwd,
          sessionId: req.sessionId,
          prompt: briefed(req, turnText(req.turn ?? req.prompt, { readonly: autonomy === 'full' ? undefined : prompts().accessNote[autonomy] })),
          config: (options) => pinModel(options, req.model),
          askMode: held?.mode,
          openMode: d.restricted?.mode,
          policy: ACCESS_POLICY[autonomy],
          turnUsage: false,
          log: this.log,
          greeted: async (init) => {
            const probe = await latest;
            if ('error' in probe) return `${d.label}: ${probe.error}`;
            this.found = { path, version: probe.version };
            const version = init?.agentInfo?.version;
            if (check.acpVersion !== undefined && version !== check.acpVersion) this.moved = String(version ?? '?');
            const why = this.barred(autonomy)?.why;
            return why && t().descriptors.cannot(d.label, t().composer.autonomy[autonomy].label, why);
          },
        },
        (e) => {
          timers.event();
          onEvent(e);
        },
        ac.signal,
      );
      if (broke === 'unasked') this.known.distrust(d.id, path, autonomy, out.error!);
      const error = out.ok || signal.aborted ? out.error : (expired ?? out.error);
      return { ...out, ...(error && { error }), sessionLost: false, ...(window && { context: { used: window.used, limit: window.size } }) };
    } finally {
      timers.close();
      signal.removeEventListener('abort', stop);
    }
  }

  /** The protocol says nothing about a subscription's quota, so routing never holds one against it. */
  async readLimits(): Promise<AgentLimits> {
    return { fiveHour: null, weekly: null, updatedAt: Date.now() };
  }

  /** As the CLI listed them when it was checked: asking again would start it for every look at the panel. */
  async listModels(): Promise<string[]> {
    const c = this.checked();
    return 'check' in c ? c.check.models : [];
  }
}

/** Why a step of the check doesn't count as passed. */
export function explain(step: CheckStep): string | undefined {
  return step.verdict === 'passed' ? undefined : (step.why ?? t().descriptors.verdict[step.verdict]);
}

/** The pinned model, by the CLI's own option. One it doesn't offer stops the run: its default would pass for the pin. */
function pinModel(options: ConfigOption[], model: string | undefined): [string, string][] {
  if (!model) return [];
  const option = optionFor(options, 'model');
  if (!optionValues(option).includes(model)) throw new Error(t().cli.noModel(model));
  return [[option!.id, model]];
}
