// Roles picked per chat (P01S08C01): the owner in auto mode, the team lead, the brainstorm moderator, and what
// happens when a picked agent can't work (2A: the pick stays, the CEO is asked to pick again, nobody takes over).
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { panelMemory, readPanelMemory } from '../core/restore';
import { pickedFor, pickRole, withoutRoles, withValidRoles } from '../core/roles';
import { Router } from '../core/router';
import { AGENT_IDS, messageText, type AgentAdapter, type AgentId, type AgentLimits, type Autonomy, type Prefs } from '../core/types';
import { ChatSession } from '../host/session';
import { until } from './session-host';

process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'harness-roles-'));
const pkg = require('../../package.json');
const defaults = pkg.contributes.configuration.properties;

const PREFS: Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'auto', autopilot: false };

interface Run {
  agent: AgentId;
  prompt: string;
  classifier: boolean;
  autonomy: Autonomy;
}

const leadPlans = (prompt: string) => prompt.includes('team-plan') && !prompt.includes('team-status');
const checks = (prompt: string) => prompt.includes('team-status');
const plan = (agent: AgentId) =>
  `Plan.\n\n\`\`\`team-plan\n${JSON.stringify({ tasks: [{ id: 't1', title: 't1', agent, domain: 'code', tier: 'standard', dependsOn: [], task: 'do t1' }] })}\n\`\`\``;
const verdict = 'Checked.\n\n```team-status\n{"status": "done", "reason": "ok"}\n```';
/** Every agent can lead: it plans, checks, or just answers. */
const reply = (prompt: string) => (checks(prompt) ? verdict : leadPlans(prompt) ? plan('claude') : 'done');

/**
 * A panel chat whose agents are stand-ins: every run is recorded, none starts a CLI. The LLM classifier sees work
 * mentioning "migrate" as team work. `limits` can be changed between steps; `hold(agent)` keeps its next run going.
 */
function chatWith(prefs: Prefs) {
  const runs: Run[] = [];
  const limits: Partial<Record<AgentId, AgentLimits>> = {};
  /** `fail(agent, prompt)` returns the error a run should end with, if any. */
  const faults: { fail?: (agent: AgentId, prompt: string) => string | undefined } = {};
  const gates = new Map<AgentId, Promise<void>>();
  const adapters = Object.fromEntries(
    AGENT_IDS.map((id) => [
      id,
      {
        id,
        detect: async () => ({ id, installed: true }),
        async run(req, onEvent) {
          const classifier = !!req.jsonSchema;
          runs.push({ agent: id, prompt: req.prompt, classifier, autonomy: req.autonomy });
          if (classifier) {
            const team = /migrate/.test(req.prompt);
            return { ok: true, text: '', structured: { tier: 'standard', domain: 'code', needsChanges: false, team, reason: 'router' } };
          }
          const gate = gates.get(id);
          gates.delete(id);
          await gate;
          const error = faults.fail?.(id, req.prompt);
          if (error) return { ok: false, text: '', error };
          const text = reply(req.prompt);
          onEvent({ kind: 'text', delta: text });
          return { ok: true, text };
        },
      } satisfies AgentAdapter,
    ]),
  ) as unknown as Record<AgentId, AgentAdapter>;
  const router = new Router(
    () => ({ classifier: 'llm', affinity: defaults['harness.routing.affinity'].default, models: defaults['harness.models'].default, strengths: {} }),
    adapters,
    () => tmpdir(),
  );
  const session = new ChatSession(
    'panel',
    prefs,
    {
      adapters,
      router,
      log: { info: () => {}, error: () => {} },
      cwd: () => tmpdir(),
      available: () => [...AGENT_IDS],
      limits: () => limits,
      onLimits: () => {},
      onExhausted: () => {},
      onRunEnd: () => {},
      maxIterations: () => 1,
      maxHandoffs: () => 3,
    },
    { save: async () => {}, setLast: async () => {} } as any,
    () => {},
    () => {},
    () => {},
  );
  const worked = (from = 0) => runs.slice(from).filter((r) => !r.classifier).map((r) => r.agent);
  const classified = () => runs.filter((r) => r.classifier).length;
  const notices = () => session.orch.conversation.messages.filter((m) => m.role === 'system').map(messageText);
  const messages = () => session.orch.conversation.messages;
  const hold = (agent: AgentId) => {
    let open!: () => void;
    gates.set(agent, new Promise<void>((r) => (open = r)));
    return () => open();
  };
  return { session, runs, limits, faults, worked, classified, notices, messages, hold };
}

const send = (s: ChatSession, text: string, more: { priority?: boolean; phone?: boolean } = {}) => s.run({ type: 'send', text, prefs: s.prefs, ...more });
const spent = (): AgentLimits => ({ exhausted: { until: Date.now() / 1000 + 3600, message: 'quota' }, updatedAt: Date.now() });

test('roles: picks are kept per role, unknown agents drop only their role, new chats start automatic', () => {
  let prefs = pickRole(PREFS, 'lead', 'codex');
  prefs = pickRole(prefs, 'moderator', 'gemini');
  assert.deepEqual(prefs.roles, { lead: 'codex', moderator: 'gemini' });
  prefs = pickRole(prefs, 'moderator', undefined);
  assert.deepEqual(prefs.roles, { lead: 'codex' }, 'only the moderator went back to automatic');
  assert.equal('roles' in pickRole(prefs, 'lead', undefined), false, 'no pick left: the prefs look as before roles existed');
  assert.equal(pickedFor(PREFS, 'owner'), undefined);

  const odd = { ...PREFS, roles: { owner: 'grok', lead: 'codex', chair: 'claude' } } as unknown as Prefs;
  assert.deepEqual(withValidRoles(odd).roles, { lead: 'codex' }, 'unknown agents and roles are dropped one by one');
  assert.equal('roles' in withValidRoles({ ...PREFS, roles: 'codex' } as unknown as Prefs), false);
  assert.equal('roles' in withoutRoles({ ...PREFS, roles: { lead: 'codex' } }), false);

  const memory = panelMemory('c1', true, { ...PREFS, roles: { owner: 'claude', moderator: 'gemini' } });
  assert.deepEqual(readPanelMemory(memory).prefs?.roles, { owner: 'claude', moderator: 'gemini' }, 'a reload brings the roles back');
  assert.deepEqual(readPanelMemory({ ...memory, prefs: { ...PREFS, roles: { owner: 'grok' } } }).prefs, PREFS, 'an old or odd save is automatic');
});

test('roles: with an owner, auto mode gives unnamed messages to the owner alone: no router, no team; names still win', async () => {
  const c = chatWith({ ...PREFS, roles: { owner: 'claude' } });
  await send(c.session, 'migrate the whole storage layer');
  assert.deepEqual(c.worked(), ['claude'], 'only the owner works');
  assert.equal(c.classified(), 0, 'the router did not choose');
  assert.ok(!c.runs.some((r) => leadPlans(r.prompt)), 'no team plan');
  assert.equal(c.messages().find((m) => m.agent === 'claude')?.picked, true);

  const from = c.runs.length;
  await send(c.session, '@codex have a look at this');
  assert.deepEqual(c.worked(from), ['codex'], 'a name goes to that agent, not the owner');
  const both = c.runs.length;
  await send(c.session, '@codex @gemini compare the two approaches');
  assert.deepEqual(c.worked(both).sort(), ['codex', 'gemini'], 'several names: those agents, not the owner');
  const all = c.runs.length;
  await send(c.session, '@all which one is faster?');
  assert.deepEqual([...new Set(c.worked(all))].sort(), ['claude', 'codex', 'gemini'], 'everyone named: a discussion as before');

  // Back to automatic: the router chooses again, and big work goes to the team.
  c.session.setPrefs(pickRole(c.session.prefs, 'owner', undefined));
  const again = c.runs.length;
  await send(c.session, 'migrate the whole storage layer');
  assert.ok(c.runs.slice(again).some((r) => r.classifier), 'the router chose');
  assert.ok(c.runs.slice(again).some((r) => leadPlans(r.prompt)), 'and handed it to the team');
});

test('roles: sent ahead without a name, the owner gets it; the router does not choose', async () => {
  const c = chatWith({ ...PREFS, roles: { owner: 'gemini' } });
  const release = c.hold('claude');
  void send(c.session, '@claude refactor the long module');
  await until(() => c.worked().includes('claude'), 'Claude at work');
  await send(c.session, 'is the parser right?', { priority: true });
  await until(() => c.worked().includes('gemini'), 'Gemini answers');
  assert.equal(c.classified(), 0);
  assert.equal(c.runs.find((r) => r.agent === 'gemini')?.autonomy, 'readonly', 'idle: answered aside, read-only');
  release();
  await until(() => !c.session.orch.running, 'done');
});

test('roles: an owner who cannot work keeps the pick; the message stays with the reason and nobody starts', async () => {
  const c = chatWith({ ...PREFS, roles: { owner: 'codex' } });
  c.limits.codex = spent();
  await send(c.session, 'fix the flaky test');
  assert.deepEqual(c.worked(), [], 'nobody else answers');
  assert.equal(c.classified(), 0);
  assert.ok(c.messages().some((m) => m.role === 'user' && messageText(m) === 'fix the flaky test'), 'the message stays in the chat');
  assert.match(c.notices().join('\n'), /Codex is out of quota.*pick another owner/);
  assert.equal(c.session.prefs.roles?.owner, 'codex', 'the pick stays');

  // A member left out of the chat is the same.
  const d = chatWith({ ...PREFS, agents: ['claude', 'gemini'], roles: { owner: 'codex' } });
  await send(d.session, 'fix the flaky test');
  assert.deepEqual(d.worked(), []);
  assert.match(d.notices().join('\n'), /Codex is not taking part in this chat.*pick another owner/);
});

test('roles: the picked lead plans, checks and gets no takeover; tasks still go to whom the plan names', async () => {
  const c = chatWith({ ...PREFS, mode: 'team', roles: { lead: 'codex', owner: 'claude' } });
  await send(c.session, 'add a settings page');
  const plans = c.runs.filter((r) => !r.classifier && leadPlans(r.prompt)).map((r) => r.agent);
  const reviews = c.runs.filter((r) => !r.classifier && checks(r.prompt)).map((r) => r.agent);
  assert.deepEqual(plans, ['codex'], 'the lead plans: the owner does not matter in team mode');
  assert.deepEqual(reviews, ['codex'], 'and checks');
  assert.ok(c.worked().includes('claude'), 'the task went to the agent the plan names');
  const planMsg = c.messages().find((m) => m.kind === 'plan')!;
  assert.equal(planMsg.picked, true);
});

test('roles: a lead who cannot lead stops team work on the spot, even in a chat down to one member', async () => {
  const away = chatWith({ ...PREFS, mode: 'team', agents: ['claude', 'gemini'], roles: { lead: 'codex' } });
  await send(away.session, 'add a settings page');
  assert.deepEqual(away.worked(), [], 'no plan by someone else');
  assert.match(away.notices().join('\n'), /pick another team lead/);

  const alone = chatWith({ ...PREFS, mode: 'team', agents: ['claude'], roles: { lead: 'codex' } });
  await send(alone.session, 'add a settings page');
  assert.deepEqual(alone.worked(), [], 'the one member left does not take the work');
  assert.equal(alone.classified(), 0);
  assert.equal(alone.session.prefs.roles?.lead, 'codex');
});

test('roles: a lead out of quota before the check leaves the done tasks and asks for another pick', async () => {
  const c = chatWith({ ...PREFS, mode: 'team', roles: { lead: 'codex' } });
  const release = c.hold('claude');
  const run = send(c.session, 'add a settings page');
  await until(() => c.worked().includes('claude'), 'the task runs');
  c.limits.codex = spent();
  release();
  await run;
  await until(() => !c.session.orch.running, 'done');
  assert.ok(!c.runs.some((r) => checks(r.prompt)), 'nobody checks in the lead\'s place');
  const planMsg = c.messages().find((m) => m.kind === 'plan')!;
  assert.equal(planMsg.plan?.[0].status, 'done', 'the done task stays');
  assert.match(c.notices().join('\n'), /Codex is out of quota.*pick another team lead/);
});

test('roles: the picked moderator sums up; one who cannot leaves the answers without a summary', async () => {
  const c = chatWith({ ...PREFS, mode: 'brainstorm', roles: { moderator: 'gemini' } });
  await send(c.session, 'which database should we use?');
  const summary = c.messages().find((m) => m.kind === 'synthesis');
  assert.equal(summary?.agent, 'gemini');
  assert.equal(summary?.picked, true);

  const d = chatWith({ ...PREFS, mode: 'brainstorm', roles: { moderator: 'gemini' } });
  d.limits.gemini = spent();
  await send(d.session, 'which database should we use?');
  assert.ok(d.messages().filter((m) => m.kind === 'brainstorm' && m.status === 'done').length >= 2, 'the answers are there');
  assert.ok(!d.messages().some((m) => m.kind === 'synthesis'), 'no summary by someone else');
  assert.match(d.notices().join('\n'), /Gemini is out of quota.*pick another moderator/);
});

test('roles: retrying the owner\'s answer stays with the owner; out of quota, the CEO is asked instead of a takeover', async () => {
  const c = chatWith({ ...PREFS, roles: { owner: 'claude' } });
  await send(c.session, 'explain the cache');
  const answer = c.messages().find((m) => m.agent === 'claude')!;
  c.limits.claude = spent();
  const from = c.runs.length;
  await c.session.run({ type: 'rerun', id: answer.id, stronger: false });
  assert.deepEqual(c.worked(from), [], 'no colleague takes the retry over');
  assert.match(c.notices().join('\n'), /pick another owner/);
});

test('roles: brainstorm mode does not read the owner: everyone answers, the moderator is chosen as before', async () => {
  const c = chatWith({ ...PREFS, mode: 'brainstorm', roles: { owner: 'claude' } });
  await send(c.session, 'which database should we use?');
  assert.deepEqual(c.messages().filter((m) => m.kind === 'brainstorm').map((m) => m.agent).sort(), ['claude', 'codex', 'gemini']);
  assert.ok(c.messages().some((m) => m.kind === 'synthesis' && !m.picked), 'an automatic summary');
});

test('roles: a message from the phone is routed as before, and the chat keeps its roles', async () => {
  const c = chatWith({ ...PREFS, roles: { owner: 'claude' } });
  await send(c.session, 'migrate the whole storage layer', { phone: true });
  assert.ok(c.classified() > 0, 'the router chose, as before roles existed');
  assert.equal(c.session.prefs.roles?.owner, 'claude', 'the desktop pick stays');
});

// ---------- Review 1 (2026-12-06): the paths a first round missed ----------

test('roles (review 1): sent ahead to a busy owner, the message is still the owner\'s when it is read', async () => {
  const c = chatWith({ ...PREFS, roles: { owner: 'codex' } });
  const release = c.hold('codex');
  const first = send(c.session, 'start the long job');
  await until(() => c.worked().includes('codex'), 'the owner at work');
  await send(c.session, 'also check the logs', { priority: true });
  await until(() => c.session.orch.conversation.followups?.[0]?.agent === 'codex' || undefined, 'hanging under the owner\'s work');
  c.limits.codex = spent();
  release();
  await first;
  await until(() => !c.session.orch.running && !c.session.queue.length, 'the queue ran');
  assert.deepEqual(c.worked(), ['codex'], 'the owner, now out of quota, is not started again, and nobody else is');
  assert.match(c.notices().join('\n'), /Codex is out of quota.*pick another owner/);
});

test('roles (review 1): the owner\'s side answer, retried after a failure, stays with the owner', async () => {
  const c = chatWith({ ...PREFS, roles: { owner: 'gemini' } });
  c.faults.fail = (agent) => (agent === 'gemini' ? 'connection reset' : undefined);
  const release = c.hold('claude');
  void send(c.session, '@claude refactor the long module');
  await until(() => c.worked().includes('claude'), 'Claude at work');
  await send(c.session, 'is the parser right?', { priority: true });
  const side = await until(() => c.messages().find((m) => m.side && m.status === 'error'), 'the side answer failed');
  assert.equal(side.picked, true);
  c.faults.fail = undefined;
  const from = c.runs.length;
  await c.session.run({ type: 'rerun', id: side.id, stronger: false });
  assert.deepEqual(c.worked(from), ['gemini'], 'retried by the owner, not handed to a colleague');
  release();
  await until(() => !c.session.orch.running, 'done');
});

test('roles (review 2): a discussion addressed to two agents is not summed up by a moderator outside them', async () => {
  const c = chatWith({ ...PREFS, mode: 'brainstorm', roles: { moderator: 'codex' } });
  await send(c.session, '@claude @gemini compare the two approaches');
  assert.deepEqual(c.worked().sort(), ['claude', 'gemini'], 'Codex gets nothing to sum up');
  assert.ok(!c.messages().some((m) => m.kind === 'synthesis'));
  assert.equal(c.messages().filter((m) => m.kind === 'brainstorm' && m.status === 'done').length, 2, 'both answers stay');
  assert.match(c.notices().join('\n'), /Codex is not among the recipients.*pick another moderator/);
});

test('roles (review 3): everyone named in team mode is a discussion: an unusable lead does not block it', async () => {
  const c = chatWith({ ...PREFS, mode: 'team', agents: ['claude', 'gemini'], roles: { lead: 'codex', moderator: 'gemini' } });
  await send(c.session, '@all which database should we use?');
  assert.deepEqual(c.messages().filter((m) => m.kind === 'brainstorm').map((m) => m.agent).sort(), ['claude', 'gemini']);
  assert.equal(c.messages().find((m) => m.kind === 'synthesis')?.agent, 'gemini', 'summed up by the picked moderator');
  assert.ok(!c.notices().some((n) => /team lead/.test(n)), 'nothing about the lead');
});

test('roles (review 4): buttons pressed on the phone run without the desktop\'s roles; the desktop keeps them', async () => {
  const c = chatWith({ ...PREFS, mode: 'team', roles: { lead: 'gemini' } });
  c.limits.gemini = spent();
  await send(c.session, 'add a settings page', { phone: true });
  const report = await until(() => c.messages().find((m) => m.kind === 'report' && m.status === 'done'), 'the automatic lead checked');
  const from = c.runs.length;
  await c.session.run({ type: 'continueTeam', id: report.id, phone: true });
  assert.ok(c.runs.slice(from).some((r) => leadPlans(r.prompt) && r.agent !== 'gemini'), 'another iteration, planned by an automatic lead');
  assert.ok(!c.notices().some((n) => /pick another/.test(n)), 'nobody is asked to pick again');
  assert.equal(c.session.prefs.roles?.lead, 'gemini', 'the desktop pick stays');
});

test('roles (review 5): a picked agent out of quota mid-run is not replaced; the chat says which role to pick again', async () => {
  const c = chatWith({ ...PREFS, roles: { owner: 'claude' } });
  c.faults.fail = (agent) => (agent === 'claude' ? 'Claude AI usage limit reached|1761000000' : undefined);
  await send(c.session, 'explain the cache');
  const answer = c.messages().find((m) => m.agent === 'claude')!;
  assert.equal(answer.outOfQuota, true);
  assert.deepEqual(c.worked(), ['claude'], 'no colleague takes the answer over');
  assert.match(c.notices().join('\n'), /Claude is out of quota.*pick another owner/);

  const d = chatWith({ ...PREFS, mode: 'team', roles: { lead: 'codex' } });
  d.faults.fail = (agent, prompt) => (agent === 'codex' && leadPlans(prompt) ? 'usage limit reached' : undefined);
  await send(d.session, 'add a settings page');
  assert.deepEqual(d.worked(), ['codex'], 'the plan is not handed to another lead');
  assert.match(d.notices().join('\n'), /Codex is out of quota.*pick another team lead/);
});

test('roles (review 6): retrying a failed summary asks the moderator picked now, read-only', async () => {
  const moderates = (prompt: string) => prompt.includes('moderator of a team brainstorm');
  const c = chatWith({ ...PREFS, mode: 'brainstorm', autonomy: 'full', roles: { moderator: 'gemini' } });
  c.faults.fail = (agent, prompt) => (agent === 'gemini' && moderates(prompt) ? 'connection reset' : undefined);
  await send(c.session, 'which database should we use?');
  const failed = c.messages().find((m) => m.kind === 'synthesis' && m.status === 'error')!;
  assert.equal(failed.agent, 'gemini');
  c.session.setPrefs(pickRole(c.session.prefs, 'moderator', 'codex'));
  c.faults.fail = undefined;
  const from = c.runs.length;
  await c.session.run({ type: 'rerun', id: failed.id, stronger: false });
  const retry = c.runs.slice(from).filter((r) => !r.classifier);
  assert.deepEqual(retry.map((r) => r.agent), ['codex'], 'the moderator picked now');
  assert.equal(retry[0].autonomy, 'readonly');
});
