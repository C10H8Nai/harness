// Stand-in agents for the "send ahead" tests (P01S04): chats whose runs are recorded and never start a CLI.
import { tmpdir } from 'node:os';
import { Router } from '../core/router';
import { AGENT_IDS, inboxText, messageText, type AgentAdapter, type AgentId, type AgentLimits, type Autonomy, type Prefs, type RunRequest, type SteerResult } from '../core/types';
import { ChatSession } from '../host/session';

const pkg = require('../../package.json');
const defaults = pkg.contributes.configuration.properties;

export const PREFS: Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'full', autopilot: false };

export interface Run {
  agent: AgentId;
  prompt: string;
  classifier: boolean;
  autonomy: Autonomy;
  sessionId?: string;
  ephemeral?: boolean;
  /** The CLI session the run ended in. */
  answeredIn?: string;
  /** Messages written into the run while it worked (P01S04C03). */
  steered: string[];
  /** Writes the message still waiting in the adapter (`steer: 'waiting'`). */
  letThrough?: () => void;
}

const stopped = (signal: AbortSignal) => new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r())));

/**
 * Chats whose agents are stand-ins: every run is recorded, none starts a CLI. `hold(agent)` keeps the agent's next run
 * (the next one `match` accepts) going until released or stopped; `hold('router')` does the same for the classifier,
 * which sees every task as team work. `overlaps` lists agents started while a run of theirs was still going.
 */
export function team(
  opts: {
    classifier?: 'llm' | 'heuristic';
    replies?: Partial<Record<AgentId, (prompt: string) => string>>;
    /** Shown by the agent's runs before they wait for their release. */
    partial?: Partial<Record<AgentId, string>>;
    /** The error a run ends with instead of a reply (none: it succeeds). */
    errors?: Partial<Record<AgentId, (prompt: string) => string | undefined>>;
    /**
     * The agent's runs take messages mid-turn (P01S04C03): each is taken in at once, or reported late, missed or uncertain when the run ends.
     * `waiting`: never written, like one behind an earlier message Codex hasn't read (P01S25C03).
     */
    steer?: Partial<Record<AgentId, SteerResult | 'waiting'>>;
    /** Written in the same read as the CLI's echo of a message it took in (P01S04C06). */
    echo?: Partial<Record<AgentId, string>>;
    /** A stopped run's process takes until then to go. */
    dying?: Promise<void>;
    maxIterations?: number;
    limits?: Partial<Record<AgentId, AgentLimits>>;
    /** Why an agent can't work with an access (P01S32C02). Read when asked, so a test may change it. */
    barred?: Partial<Record<AgentId, Partial<Record<Autonomy, string>>>>;
  } = {},
) {
  const runs: Run[] = [];
  const gates = new Map<AgentId | 'router', { open: Promise<void>; match?: (req: RunRequest) => boolean }>();
  let sessions = 0;
  /** Agents switched off in the settings (or uninstalled) since. */
  const off = new Set<AgentId>();
  const live = new Map<AgentId, number>();
  const overlaps: AgentId[] = [];
  const adapters = Object.fromEntries(
    AGENT_IDS.map((id) => [
      id,
      {
        id,
        detect: async () => ({ id, installed: true }),
        barred: (access) => {
          const why = opts.barred?.[id]?.[access];
          return why ? { why, recheck: 7 } : undefined;
        },
        async run(req, onEvent, signal) {
          const classifier = !!req.jsonSchema;
          const run: Run = { agent: id, prompt: req.prompt, classifier, autonomy: req.autonomy, sessionId: req.sessionId, ephemeral: req.ephemeral, steered: [] };
          runs.push(run);
          const missed: (() => void)[] = [];
          const steer = opts.steer?.[id];
          if (steer && req.inbox) {
            req.inbox.write = (text, taken, claim) => {
              // Still behind an earlier one when the run ends, so it was never written.
              if (steer === 'waiting') {
                return new Promise((r) => {
                  missed.push(() => r('missed'));
                  run.letThrough = () => {
                    if (claim?.() === false) return r('missed');
                    run.steered.push(inboxText(text));
                    taken?.(false);
                    r('adopted');
                  };
                });
              }
              if (claim?.() === false) return Promise.resolve('missed');
              run.steered.push(inboxText(text));
              if (steer !== 'adopted') return new Promise((r) => missed.push(() => r(steer)));
              taken?.(false);
              if (opts.echo?.[id]) onEvent({ kind: 'text', delta: opts.echo[id]! });
              return Promise.resolve('adopted');
            };
          }
          if (!classifier && opts.partial?.[id]) onEvent({ kind: 'text', delta: opts.partial[id]! });
          const key = classifier ? 'router' : id;
          const held = gates.get(key);
          const gate = held && (!held.match || held.match(req)) ? held.open : undefined;
          if (gate) gates.delete(key);
          if (!classifier) {
            live.set(id, (live.get(id) ?? 0) + 1);
            if (live.get(id)! > 1) overlaps.push(id);
          }
          try {
            if (gate) await Promise.race([gate, stopped(signal)]);
            if (signal.aborted) await opts.dying;
          } finally {
            if (!classifier) live.set(id, live.get(id)! - 1);
            // Like a CLI's process: gone before what it missed is reported.
            if (req.inbox) req.inbox.write = undefined;
            for (const m of missed) m();
          }
          if (signal.aborted) return { ok: false, text: '', error: 'stopped' };
          const error = classifier ? undefined : opts.errors?.[id]?.(req.prompt);
          if (error) return { ok: false, text: '', error };
          if (classifier) return { ok: true, text: '', structured: { tier: 'standard', domain: /essay/.test(req.prompt) ? 'writing' : 'code', needsChanges: false, team: true, reason: 'router' } };
          const text = opts.replies?.[id]?.(req.prompt) ?? `${id}: done`;
          onEvent({ kind: 'text', delta: text });
          run.answeredIn = req.sessionId ?? `${id}-${++sessions}`;
          return { ok: true, text, sessionId: run.answeredIn };
        },
      } satisfies AgentAdapter,
    ]),
  ) as unknown as Record<AgentId, AgentAdapter>;
  const router = new Router(
    () => ({ classifier: opts.classifier ?? 'heuristic', affinity: defaults['harness.routing.affinity'].default, models: defaults['harness.models'].default, strengths: {} }),
    adapters,
    () => tmpdir(),
  );
  const chat = (prefs: Prefs = PREFS, store: unknown = { save: async () => {}, setLast: async () => {} }) =>
    new ChatSession(
      'panel',
      prefs,
      {
        adapters,
        router,
        log: { info: () => {}, error: () => {} },
        cwd: () => tmpdir(),
        available: () => AGENT_IDS.filter((id) => !off.has(id)),
        limits: () => opts.limits ?? {},
        onLimits: () => {},
        onExhausted: () => {},
        onRunEnd: () => {},
        maxIterations: () => opts.maxIterations ?? 1,
        maxHandoffs: () => 3,
      },
      store as any,
      () => {},
      () => {},
      () => {},
    );
  const hold = (key: AgentId | 'router', match?: (req: RunRequest) => boolean) => {
    let release!: () => void;
    gates.set(key, { open: new Promise<void>((r) => (release = r)), match });
    return () => release();
  };
  /** Agents started for work since run `from` (the classifier's runs aside). */
  const worked = (from = 0) => runs.slice(from).filter((r) => !r.classifier).map((r) => r.agent);
  return { runs, worked, chat, hold, off, overlaps };
}

export const send = (s: ChatSession, text: string, priority = false) => s.run({ type: 'send', text, prefs: s.prefs, ...(priority && { priority: true }) });
export const texts = (s: ChatSession) => s.queue.map((q) => q.text);
export const tick = () => new Promise((r) => setTimeout(r, 30));
export const notices = (s: ChatSession) => s.orch.conversation.messages.filter((m) => m.role === 'system').map(messageText);

