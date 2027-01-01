// Each chat's members (P01S03C01, formerly P00S03C01): the pick's checks, which agents a chat puts to work, and how tabs keep their pick.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chatMembers, pickMembers, toggleMember, usable, validMembers, withMembers, withValidMembers } from '../core/members';
import { setLooks } from '../core/appearance';
import { parseMentions } from '../core/mentions';
import { mentionTaken } from '../core/orchestrator';
import { panelMemory, readPanelMemory } from '../core/restore';
import { registerMembers } from '../core/roster';
import { Router } from '../core/router';
import { AGENT_IDS, messageText, type AgentAdapter, type AgentId, type AgentView, type ChatMessage, type Prefs, type ViewState } from '../core/types';
import { ChatSession } from '../host/session';
import { startHost, until } from './session-host';
import { notices as noticesOf, send, team as standIns } from './stand-in-team';
import { fakeWebview, memento, mock } from './vscode-mock';

process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'harness-members-'));
const pkg = require('../../package.json');
const defaults = pkg.contributes.configuration.properties;

const PREFS: Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: false };
const view = (id: AgentId, more: Partial<AgentView> = {}): AgentView => ({ id, label: id, installed: true, enabled: true, busy: false, models: [], ...more });

test('members: a malformed pick is dropped on load, the other prefs stay', () => {
  assert.deepEqual(withValidMembers(PREFS), PREFS, 'prefs saved before members existed');
  for (const agents of [['claude', 'claude'], 'claude', null]) {
    assert.deepEqual(withValidMembers({ ...PREFS, autonomy: 'full', agents } as unknown as Prefs), { ...PREFS, autonomy: 'full' }, JSON.stringify(agents));
  }
  assert.deepEqual(withValidMembers({ ...PREFS, agents: ['codex', 'claude'] }).agents, ['codex', 'claude']);
  assert.deepEqual(withValidMembers({ ...PREFS, agents: ['claude', 'grok'] }).agents, ['claude'], 'a member no longer in the roster drops out');
  assert.ok(validMembers(['gemini']));
  assert.ok(!validMembers(['gemini', 'gemini']));

  const memory = panelMemory('c1', true, { ...PREFS, agents: ['claude', 'codex'] });
  assert.deepEqual(readPanelMemory(memory).prefs?.agents, ['claude', 'codex']);
  assert.deepEqual(readPanelMemory({ ...memory, prefs: { ...PREFS, autonomy: 'full', agents: [] } }).prefs, { ...PREFS, autonomy: 'full', agents: [] }, 'a chat whose members were all removed stays without members');
  assert.deepEqual(readPanelMemory({ ...memory, prefs: { ...PREFS, agents: ['codex', 'codex'] } }).prefs, PREFS);
  assert.equal(readPanelMemory({ ...memory, prefs: { ...PREFS, mode: 'solo', agents: ['codex'] } }).prefs, undefined, 'other bad prefs still drop the prefs');
});

test('members: ticking keeps one usable member; agents off in the settings or not installed cannot join', () => {
  const all = AGENT_IDS.map((id) => view(id));
  let prefs = toggleMember(all, PREFS, 'gemini')!;
  assert.deepEqual(prefs.agents, ['claude', 'codex']);
  prefs = toggleMember(all, prefs, 'codex')!;
  assert.deepEqual(prefs.agents, ['claude']);
  assert.equal(toggleMember(all, prefs, 'claude'), undefined, 'the last member stays');
  prefs = toggleMember(all, toggleMember(all, prefs, 'gemini')!, 'codex')!;
  assert.equal('agents' in prefs, false, 'everyone again: the prefs look as before members existed');
  assert.deepEqual(pickMembers({ ...PREFS, agents: ['codex'] }, AGENT_IDS), PREFS);
  // The panel leaves out Gemini, never found on this computer: everyone listed is everyone.
  const listed = [view('claude'), view('codex')];
  const alone = toggleMember(listed, PREFS, 'codex')!;
  assert.deepEqual(alone.agents, ['claude'], 'nor does it slip into the pick');
  assert.deepEqual(toggleMember(listed, alone, 'codex'), PREFS);
  assert.deepEqual(toggleMember(listed, { ...PREFS, agents: ['claude'] }, 'codex'), PREFS);

  const someOff = [view('claude'), view('codex', { installed: false }), view('gemini', { enabled: false })];
  assert.equal(toggleMember(someOff, PREFS, 'codex'), undefined, 'not installed');
  assert.equal(toggleMember(someOff, PREFS, 'gemini'), undefined, 'disabled in the settings');
  assert.equal(toggleMember(someOff, PREFS, 'claude'), undefined, 'the only usable member');
  assert.equal(toggleMember(someOff, { ...PREFS, agents: ['claude', 'codex'] }, 'claude'), undefined, 'Codex left alone could not work');

  const narrowed = withMembers(all, { agents: ['claude', 'codex'] });
  assert.deepEqual(narrowed.map((a) => [a.id, usable(a)]), [['claude', true], ['codex', true], ['gemini', false]]);
  assert.ok(withMembers(narrowed, {}).every((a) => !('excluded' in a)), 'a chat without a pick has no flag at all');
  assert.deepEqual(chatMembers(['claude', 'gemini'], { agents: ['claude', 'codex'] }), ['claude']);
  assert.deepEqual(chatMembers(['claude', 'gemini'], {}), ['claude', 'gemini']);
});

test('members: the user\'s members join the roster; disabled they keep a chat\'s picks, removed only theirs go (P01S10)', (t) => {
  t.after(() => registerMembers([]));
  // The built-in @names and the looks (the user's title, an agent's alias) are taken; the core test covers the rest.
  setLooks({ user: { title: 'Boss' }, codex: { aliases: ['pilot'] } });
  t.after(() => setLooks({}));
  const problems = registerMembers([
    { id: 'LocalQwen', label: 'Qwen' },
    { id: 'all', label: 'Everyone' },
    { id: 'boss', label: 'Boss' },
    { id: 'pilot', label: 'Pilot' },
    { id: 'oc1', label: 'Boss' },
  ], mentionTaken);
  assert.deepEqual(problems, [
    { id: 'all', kind: 'taken', index: 1 },
    { id: 'boss', kind: 'taken', index: 2 },
    { id: 'pilot', kind: 'taken', index: 3 },
    { id: 'oc1', kind: 'label', index: 4 },
  ]);
  assert.deepEqual(AGENT_IDS, ['claude', 'codex', 'gemini', 'localqwen']);
  assert.deepEqual(parseMentions('@Qwen and @localqwen, @pilot').agents, ['codex', 'localqwen'], 'its label and its id call it; the alias still calls Codex');

  // Disabled: still registered, so a reload keeps everything that names it; whether it can work is decided at dispatch.
  const saved = { ...PREFS, agents: ['claude', 'localqwen'], reviewer: 'localqwen', roles: { owner: 'localqwen' }, models: { localqwen: 'lmstudio/qwen', claude: 'opus' } } as Prefs;
  assert.deepEqual(readPanelMemory(panelMemory('c1', true, saved)).prefs, saved);

  // Removed from the settings: only what named it goes, the rest of the chat's prefs come back.
  registerMembers([]);
  assert.deepEqual(readPanelMemory(panelMemory('c1', true, saved)).prefs, { ...PREFS, agents: ['claude'], models: { claude: 'opus' } });

  // A chat kept to that member alone: no members now, and the same after the next reload; it never turns to everyone.
  const once = readPanelMemory(panelMemory('c1', true, { ...PREFS, agents: ['localqwen'] })).prefs!;
  assert.deepEqual(once.agents, []);
  assert.deepEqual(readPanelMemory(panelMemory('c1', true, once)).prefs?.agents, []);
  assert.deepEqual(chatMembers(['claude', 'codex', 'gemini'], once), []);
});

// ---------- A chat session with in-process agents: what it puts to work ----------

interface Run {
  agent: AgentId;
  prompt: string;
  classifier: boolean;
}

const leadPlans = (prompt: string) => prompt.includes('team-plan') && !prompt.includes('team-status');
const checks = (prompt: string) => prompt.includes('team-status');
const plan = (tasks: { id: string; agent: AgentId; domain?: string; dependsOn?: string[] }[]) =>
  `Plan.\n\n\`\`\`team-plan\n${JSON.stringify({
    tasks: tasks.map((t) => ({ id: t.id, title: t.id, agent: t.agent, domain: t.domain ?? 'code', tier: 'standard', dependsOn: t.dependsOn ?? [], task: `do ${t.id}` })),
  })}\n\`\`\``;

/** A panel chat whose agents are stand-ins: every run is recorded (the classifier's apart) and none starts a CLI. */
function chatWith(opts: {
  classifier?: 'llm' | 'heuristic';
  replies?: Partial<Record<AgentId, (prompt: string) => string>>;
  available?: () => AgentId[];
} = {}) {
  const runs: Run[] = [];
  const gates = new Map<AgentId, Promise<void>>();
  const adapters = Object.fromEntries(
    AGENT_IDS.map((id) => [
      id,
      {
        id,
        detect: async () => ({ id, installed: true }),
        async run(req, onEvent) {
          runs.push({ agent: id, prompt: req.prompt, classifier: !!req.jsonSchema });
          const gate = gates.get(id);
          gates.delete(id);
          await gate;
          const text = opts.replies?.[id]?.(req.prompt) ?? `${id}: done`;
          onEvent({ kind: 'text', delta: text });
          return { ok: true, text };
        },
      } satisfies AgentAdapter,
    ]),
  ) as unknown as Record<AgentId, AgentAdapter>;
  const router = new Router(
    () => ({ classifier: opts.classifier ?? 'heuristic', affinity: defaults['harness.routing.affinity'].default, models: defaults['harness.models'].default, strengths: {} }),
    adapters,
    () => tmpdir(),
  );
  const store = { save: async () => {}, setLast: async () => {} } as any;
  const session = new ChatSession(
    'panel',
    PREFS,
    {
      adapters,
      router,
      log: { info: () => {}, error: () => {} },
      cwd: () => tmpdir(),
      available: opts.available ?? (() => [...AGENT_IDS]),
      limits: () => ({}),
      onLimits: () => {},
      onExhausted: () => {},
      onRunEnd: () => {},
      maxIterations: () => 1,
      maxHandoffs: () => 3,
    },
    store,
    () => {},
    () => {},
    () => {},
  );
  /** Agents started for work since run `from` (the classifier's runs aside). */
  const worked = (from = 0) => runs.slice(from).filter((r) => !r.classifier).map((r) => r.agent);
  const notices = () => session.orch.conversation.messages.filter((m) => m.role === 'system').map(messageText);
  const messages = () => session.orch.conversation.messages;
  /** The next run of `agent` waits until the returned function is called. */
  const hold = (agent: AgentId) => {
    let open!: () => void;
    gates.set(agent, new Promise<void>((r) => (open = r)));
    return () => open();
  };
  return { session, runs, worked, notices, messages, hold };
}

test('hand-over: the first and last allowed attempts cannot replay a lost session or fail over to another member', async () => {
  const { step } = await import('../core/jobs');
  for (const failure of ['session', 'quota']) for (const mode of ['once', 'last', 'ordinary']) {
    const { session } = chatWith({ available: () => ['claude', 'codex'] });
    const calls: { agent: AgentId; single: boolean }[] = [];
    for (const agent of session.deps.available()) {
      session.orch.conversation.sessions[agent] = { id: 'stale', seen: 0 };
      session.deps.adapters[agent].run = async req => {
        calls.push({ agent, single: !!req.once });
        if (calls.length > 1) return { ok: true, text: 'recovered' };
        return failure === 'session' ? { ok: false, text: '', sessionLost: true, error: 'session not found' } :
          { ok: false, text: '', error: '429 Too Many Requests' };
      };
    }
    const text = 'Please fix the parser';
    if (mode === 'ordinary') {
      await session.run({ type: 'send', text, prefs: PREFS });
      assert.equal(calls.length, 2);
      assert.equal(calls[0].agent === calls[1].agent, failure === 'session');
      continue;
    }
    const j: import('../core/types').Job = {
      v: 1, id: 'j', rev: 1, at: 1, since: 1, kind: 'work', quote: text, task: text,
      from: { chat: 'a', number: 1, name: 'a', member: 'claude', message: 'u', reply: 'r', window: 'a' },
      to: { chat: 'b', number: 2, name: 'b' }, turns: {}, fails: [], wake: 'go', state: 'queued', host: 'b',
      once: mode === 'once' || undefined,
      count: { runs: mode === 'last' ? 2 : 0, proposals: 0, replies: 0, questions: 0, judges: 0, probes: 0, nudges: 0 },
    };
    const turn = { who: 'codex', at: 1, message: 'm', role: 'do' as const, window: 'b' };
    const working = step(j, { type: 'begin', turn })!;
    assert.equal(working.count.runs, mode === 'once' ? 1 : 3);
    // Leave routing automatic, so removing the dispatch guard really would start a second agent.
    const result = await session.orch.runJob({ ...turn, text, job: j.id, prefs: PREFS, once: working.once });
    assert.equal(result.why, failure === 'session' ? 'exit' : 'quota');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].single);
  }
});


test('members: routing, the classifier, broadcasts, discussions and team plans use the chat\'s members only', async () => {
  const { session, runs, worked, notices, messages } = chatWith({
    classifier: 'llm',
    replies: { claude: (p) => (leadPlans(p) ? plan([{ id: 't1', agent: 'gemini', domain: 'design' }, { id: 't2', agent: 'codex' }]) : 'claude: done') },
  });
  const duo: Prefs = { ...PREFS, agents: ['claude', 'codex'] };

  await session.run({ type: 'send', text: '@all which database fits?', prefs: duo });
  assert.deepEqual([...new Set(worked())].sort(), ['claude', 'codex'], 'both members discuss, a member sums up');
  assert.ok(messages().some((m) => m.kind === 'synthesis'));

  let from = runs.length;
  await session.run({ type: 'send', text: 'Build the board screen with tests', prefs: { ...duo, mode: 'team' } });
  const team = messages().find((m) => m.kind === 'plan')!;
  assert.equal(team.agent, 'claude');
  assert.deepEqual(team.plan?.map((t) => t.agent), ['claude', 'codex'], 'the lead named Gemini: a member takes the task');
  assert.ok(worked(from).every((a) => a !== 'gemini'));

  from = runs.length;
  await session.run({ type: 'send', text: 'Refactor the parser module', prefs: { ...PREFS, agents: ['codex', 'gemini'] } });
  assert.deepEqual(runs.slice(from).filter((r) => r.classifier).map((r) => r.agent), ['codex'], 'the cheapest member classifies, not Claude');
  assert.ok(runs.slice(from).every((r) => r.agent !== 'claude'));

  from = runs.length;
  const before = messages().length;
  await session.run({ type: 'send', text: '@claude take a look', prefs: { ...PREFS, agents: ['codex', 'gemini'] } });
  assert.equal(runs.length, from, 'calling a non-member starts nobody, not even someone else');
  assert.equal(messages().length, before + 2);
  assert.match(notices().at(-1)!, /^Not taking part in this chat: Claude\./);

  await session.run({ type: 'send', text: '@claude @codex take a look', prefs: { ...PREFS, agents: ['codex', 'gemini'] } });
  assert.deepEqual(worked(from), ['codex'], 'the member named with it answers');
});

test('members: a member that waits to be named works when a chat picks it, as its owner or among its members (P01S10)', async (t) => {
  t.after(() => registerMembers([]));
  registerMembers([{ id: 'LocalQwen', label: 'Qwen' }, { id: 'helper', label: 'Helper' }]);
  let off: AgentId[] = [];
  const { session, runs, worked, notices } = chatWith({ available: () => AGENT_IDS.filter((a) => !off.includes(a)) });

  // Picked as the owner: unnamed messages are its own. Disabled, the pick stays and nobody else takes over.
  const owned: Prefs = { ...PREFS, roles: { owner: 'localqwen' } };
  let from = runs.length;
  await session.run({ type: 'send', text: 'Tidy the imports', prefs: owned });
  assert.deepEqual(worked(from), ['localqwen']);
  off = ['localqwen'];
  for (const prefs of [owned, { ...owned, agents: ['localqwen'] }]) {
    from = runs.length;
    await session.run({ type: 'send', text: 'Tidy the imports again', prefs });
    assert.deepEqual(worked(from), [], 'disabled: nobody starts');
    assert.match(notices().at(-1)!, /^Qwen .*pick another owner/, 'the chat\'s only member too: pick another owner');
  }
  off = [];

  // A chat kept to such members names them: unnamed messages go to them.
  from = runs.length;
  await session.run({ type: 'send', text: 'Tidy the imports', prefs: { ...PREFS, agents: ['localqwen', 'helper'] } });
  assert.equal(worked(from).length, 1);
  assert.ok(['localqwen', 'helper'].includes(worked(from)[0]));

  // A chat whose members were all removed asks for a new pick and starts nobody.
  from = runs.length;
  await session.run({ type: 'send', text: 'Tidy the imports', prefs: { ...PREFS, agents: [] } });
  assert.deepEqual(worked(from), []);
  assert.equal(notices().at(-1), 'The members picked for this chat were removed from the settings. Pick its members again.');

  // Removed after it answered: its old answers still say who wrote them, to the next colleague too.
  registerMembers([{ id: 'helper', label: 'Helper' }]);
  from = runs.length;
  await session.run({ type: 'send', text: '@claude what did the others say?', prefs: PREFS });
  const prompt = runs.slice(from).find((r) => r.agent === 'claude')!.prompt;
  assert.match(prompt, /\[localqwen\] : localqwen: done/);
  assert.ok(!prompt.includes('undefined'));
});

test('members: with nobody else on the computer a member takes unnamed work, unless it is set to wait (P01S32C01)', async (t) => {
  t.after(() => registerMembers([]));
  registerMembers([{ id: 'maid', label: 'Maid' }, { id: 'quiet', label: 'Quiet', autoPick: false }]);
  let here: AgentId[] = ['maid', 'quiet'];
  const { session, runs, worked, notices } = chatWith({
    available: () => here,
    replies: { maid: (p) => (leadPlans(p) ? plan([{ id: 't1', agent: 'quiet' }]) : 'maid: done') },
  });
  const sent = async (text: string, prefs: Prefs = PREFS) => {
    const from = runs.length;
    await session.run({ type: 'send', text, prefs });
    return worked(from);
  };
  assert.deepEqual(await sent('Which database fits?'), ['maid']);
  assert.deepEqual(await sent('And for a phone app?'), ['maid']);
  assert.deepEqual(await sent('Which database fits?', { ...PREFS, mode: 'brainstorm' }), ['maid']);
  const team = await sent('Build the board screen with tests', { ...PREFS, mode: 'team' });
  assert.deepEqual([team[0], team[1]], ['maid', 'quiet'], 'it leads, and may still assign the one that waits');

  here = ['quiet'];
  for (const mode of ['auto', 'team', 'brainstorm'] as const) {
    assert.deepEqual(await sent('Tidy the imports', { ...PREFS, mode }), [], mode);
    assert.match(notices().at(-1)!, /wait to be named: Quiet\..*@Quiet/, mode);
  }
  assert.equal(await session.orch.recipients('Tidy the imports', PREFS), undefined, 'sent ahead: nobody either');
  assert.match(notices().at(-1)!, /wait to be named: Quiet\./);
  assert.deepEqual(await sent('@Quiet tidy the imports'), ['quiet']);
  assert.deepEqual(await sent('Tidy the imports', { ...PREFS, agents: ['quiet'] }), ['quiet'], 'a chat kept to it names it');
  here = ['claude', 'quiet'];
  const kept = toggleMember(here.map((id) => view(id)), PREFS, 'claude')!;
  assert.deepEqual(kept.agents, ['quiet']);
  assert.deepEqual(await sent('Tidy the imports', kept), ['quiet'], 'unticking the others in the panel does too');

  // Claude works on this computer, only not in this chat: that is no lack of members.
  here = ['claude', 'maid'];
  assert.deepEqual(await sent('Tidy the imports', { ...PREFS, agents: ['codex', 'maid'] }), []);
  assert.match(notices().at(-1)!, /wait to be named: Maid\./);
  assert.deepEqual(await sent('Tidy the imports'), ['claude']);
});

test('members: one member, an author left out, a handoff to someone left out', async () => {
  const { session, worked, notices, messages } = chatWith({ replies: { codex: () => 'Fixed. @Claude, please check the parser.' } });
  await session.run({ type: 'send', text: '@codex fix the parser', prefs: { ...PREFS, agents: ['codex', 'gemini'] } });
  assert.deepEqual(worked(), ['codex']);
  assert.match(notices().at(-1)!, /Claude \(not taking part in this chat\)/);

  const work = messages().find((m) => m.agent === 'codex')!;
  await session.run({ type: 'review', id: work.id });
  assert.deepEqual(worked(), ['codex', 'gemini'], 'the only other member reviews');
  const review = messages().find((m) => m.kind === 'review')!;

  // Codex leaves: neither the review's fix nor a stronger rerun starts it.
  session.setPrefs({ ...PREFS, agents: ['gemini'] });
  await session.run({ type: 'fix', id: review.id });
  await session.run({ type: 'rerun', id: work.id, stronger: true });
  assert.deepEqual(worked(), ['codex', 'gemini']);
  assert.deepEqual(notices().slice(-2), Array(2).fill('Not taking part in this chat: Codex. Add them in the Members menu under the input.'));
  await session.run({ type: 'review', id: work.id });
  assert.equal(notices().at(-1), 'A review needs a second available agent.', 'Gemini alone does not review the work of an author who left');
  assert.deepEqual(worked(), ['codex', 'gemini']);

  // One member: nobody to review with, team mode answers alone.
  await session.run({ type: 'send', text: '@gemini sketch the board', prefs: { ...PREFS, agents: ['gemini'] } });
  const sketch = messages().at(-1)!;
  await session.run({ type: 'review', id: sketch.id });
  assert.equal(notices().at(-1), 'A review needs a second available agent.');
  await session.run({ type: 'send', text: 'Build the board', prefs: { ...PREFS, mode: 'team', agents: ['gemini'] } });
  assert.deepEqual(worked(), ['codex', 'gemini', 'gemini', 'gemini']);
  assert.equal(messages().at(-1)!.kind, 'answer');
});

test('members: a change mid-run leaves the planned round alone; the work after it goes to the new members', async () => {
  const { session, runs, worked, messages, hold } = chatWith({
    replies: {
      claude: (p) => (leadPlans(p) ? plan([{ id: 't1', agent: 'codex' }, { id: 't3', agent: 'claude', domain: 'frontend', dependsOn: ['t1'] }]) : 'claude: done'),
    },
  });
  const team: Prefs = { ...PREFS, mode: 'team', autonomy: 'auto' };
  const open = hold('codex');
  const running = session.run({ type: 'send', text: 'Build the task list', prefs: team });
  await until(() => runs.some((r) => r.agent === 'codex') || undefined, 'codex task started');
  session.setPrefs({ ...team, agents: ['codex', 'gemini'] });
  open();
  await running;
  const planned = messages().find((m) => m.kind === 'plan')!;
  assert.deepEqual(planned.plan?.map((t) => [t.id, t.agent, t.status]), [['t1', 'codex', 'done'], ['t3', 'claude', 'done']], 'the round runs as planned');
  const report = messages().find((m) => m.kind === 'report')!;
  assert.equal(report.agent, 'codex', 'the check after it goes to a member');
  assert.deepEqual(worked(), ['claude', 'codex', 'claude', 'codex']);
});

test('members: an agent who leaves while the classifier or the lead is at work gets none of the new work', async () => {
  const { session, runs, worked, messages, hold } = chatWith({
    classifier: 'llm',
    replies: { claude: (p) => (leadPlans(p) ? plan([{ id: 't1', agent: 'codex' }, { id: 't2', agent: 'gemini', domain: 'design' }]) : 'claude: done') },
  });
  // Claude classifies a coding task, Codex's by affinity; Codex leaves meanwhile.
  let open = hold('claude');
  let running = session.run({ type: 'send', text: 'Fix the bug in the parser code', prefs: PREFS });
  await until(() => runs.some((r) => r.classifier) || undefined, 'classifier started');
  session.setPrefs({ ...PREFS, agents: ['claude', 'gemini'] });
  open();
  await running;
  assert.deepEqual(worked(), ['claude']);

  // Claude writes the plan with a task for Codex; Codex leaves before the plan is back.
  const team: Prefs = { ...PREFS, mode: 'team', autonomy: 'auto' };
  const from = runs.length;
  open = hold('claude');
  running = session.run({ type: 'send', text: 'Build the board with its API', prefs: team });
  await until(() => runs.length > from || undefined, 'lead planning');
  session.setPrefs({ ...team, agents: ['claude', 'gemini'] });
  open();
  await running;
  const planned = messages().find((m) => m.kind === 'plan')!;
  assert.deepEqual(planned.plan?.map((t) => [t.id, t.agent, t.status]), [['t1', 'claude', 'done'], ['t2', 'gemini', 'done']]);
  assert.ok(!worked(from).includes('codex'));
});

test('members: «Another iteration» hands the ready plan\'s tasks of an agent who left to the members', async () => {
  const { session, runs, worked, messages } = chatWith({
    replies: {
      claude: (p) =>
        checks(p) ? `Checked.\n\n${plan([{ id: 'b1', agent: 'codex' }])}\n\n\`\`\`team-status\n{"status": "continue", "reason": "tests"}\n\`\`\``
        : leadPlans(p) ? plan([{ id: 'a1', agent: 'codex' }])
        : 'claude: done',
    },
  });
  const team: Prefs = { ...PREFS, mode: 'team', autonomy: 'auto' };
  await session.run({ type: 'send', text: 'Build the API', prefs: team });
  const report = messages().find((m) => m.kind === 'report')!;
  assert.deepEqual(report.plan?.map((t) => [t.agent, t.status]), [['codex', 'pending']]);

  session.setPrefs({ ...team, agents: ['claude', 'gemini'] });
  const from = runs.length;
  await session.run({ type: 'continueTeam', id: report.id });
  assert.deepEqual(report.plan?.map((t) => [t.agent, t.status]), [['claude', 'done']]);
  assert.ok(!worked(from).includes('codex'));
});

test('members: one whose CLI can\'t be held to an access gets only the work it can do, and nobody\'s access is raised (P01S32C02)', async () => {
  const why = 'it never asks';
  const barred: Partial<Record<AgentId, Partial<Record<'readonly' | 'auto' | 'full', string>>>> = { gemini: { readonly: why, auto: why } };
  const asksGemini = (p: string) => (leadPlans(p) ? plan([{ id: 'a1', agent: 'gemini' }, { id: 'a2', agent: 'codex' }]) : /pass it on/.test(p.split('---').at(-1)!) ? 'Your turn, @gemini.' : 'claude: done');
  const errors: Partial<Record<AgentId, (p: string) => string | undefined>> = {};
  const t = standIns({ barred, errors, replies: { claude: asksGemini } });
  const chat = t.chat({ ...PREFS, autonomy: 'auto' });
  const messages = () => chat.orch.conversation.messages;
  const last = (match: (m: ChatMessage) => boolean) => messages().filter(match).at(-1)!;
  const set = (more: Partial<Prefs>) => chat.setPrefs({ ...PREFS, autonomy: 'auto', ...more });
  const edits = 'can’t work with “Edits”';
  const from = () => t.runs.length;

  // Named: told why, what it can work with, and where to check it again.
  await send(chat, '@gemini tidy the imports');
  assert.deepEqual(t.worked(), []);
  const told = messages().at(-1)!;
  assert.ok(messageText(told).startsWith(`Gemini ${edits}`), messageText(told));
  assert.match(messageText(told), /it never asks.*It can work with: Full access\.$/);
  assert.deepEqual(told.recheck, [{ agent: 'gemini', calls: 7 }]);

  // The lead gives it a task: someone who can do it with this access gets it.
  let start = from();
  set({ mode: 'team' });
  await send(chat, 'Build the board screen with tests');
  const planned = last((m) => m.kind === 'plan');
  assert.ok(planned.plan!.every((x) => x.agent !== 'gemini' && x.status === 'done'), JSON.stringify(planned.plan));
  assert.ok(!t.worked(start).includes('gemini'));

  // A colleague calls it, a retry falls to it, a review looks for someone.
  set({ agents: ['claude', 'gemini'] });
  await send(chat, '@claude check the parser and pass it on');
  assert.match(noticesOf(chat).at(-1)!, /^Not handing the turn over: Gemini \(can’t work with “Edits”/);
  const byClaude = last((m) => m.agent === 'claude' && m.status === 'done')!;
  start = from();
  await chat.run({ type: 'review', id: byClaude.id });
  assert.match(noticesOf(chat).at(-1)!, /^Nobody here can work with “Read only”.*Gemini \(it never asks\)/);
  await chat.run({ type: 'review', id: byClaude.id, reviewer: 'gemini' });
  assert.match(noticesOf(chat).at(-1)!, /^Gemini can’t work with “Read only”/);
  assert.deepEqual(t.worked(start), []);

  // Its answer was given with full access; retried with less, a colleague does it and is told why.
  set({ autonomy: 'full' });
  await send(chat, '@gemini tidy the tests');
  const byGemini = last((m) => m.agent === 'gemini' && m.status === 'done')!;
  set({});
  start = from();
  await chat.run({ type: 'rerun', id: byGemini.id, stronger: false });
  assert.equal(t.worked(start).length, 1);
  assert.notEqual(t.worked(start)[0], 'gemini');
  assert.match(messages().at(-1)!.route!.reason, /instead of Gemini, who can’t work with this access/);
  await chat.run({ type: 'review', id: byGemini.id });
  assert.notEqual(messages().at(-1)!.agent, 'gemini');

  // The lead's check failed with full access. Retried with less and without that lead, it doesn't go to one who needs full.
  errors.claude = (p) => (p.includes('team-status') ? 'no answer' : undefined);
  set({ mode: 'team', autonomy: 'full', agents: ['claude', 'codex', 'gemini'] });
  await send(chat, 'Build the login screen with tests');
  const check = last((m) => m.kind === 'report');
  assert.deepEqual([check.agent, check.status, check.route!.autonomy], ['claude', 'error', 'full']);
  for (const agents of [['gemini'], ['codex', 'gemini']] as AgentId[][]) {
    set({ mode: 'team', autonomy: 'readonly', agents });
    start = from();
    await chat.run({ type: 'rerun', id: check.id, stronger: false });
    assert.deepEqual(t.runs.slice(start).map((r) => [r.agent, r.autonomy]), agents.length === 1 ? [] : [['codex', 'readonly']]);
  }
  delete errors.claude;
  set({ agents: ['claude', 'gemini'] });

  // Aside is read-only whatever the chat has.
  set({ autonomy: 'full' });
  const release = t.hold('claude');
  const work = send(chat, '@claude refactor the long module');
  await until(() => chat.orch.running, 'Claude at work');
  start = from();
  await send(chat, '@gemini is it right?', true);
  assert.ok(!t.worked(start).includes('gemini'));
  assert.match(noticesOf(chat).at(-1)!, /^Gemini can’t work with “Read only”/);
  release();
  await work;

  // Found out while the team works: what it had left goes to the others.
  delete barred.gemini;
  set({ mode: 'team', roles: { lead: 'claude' } });
  start = from();
  const busy = t.hold('codex');
  const run = send(chat, 'Build the list screen with tests');
  await until(() => t.worked(start).includes('gemini') && t.worked(start).includes('codex'), 'both tasks started');
  barred.gemini = { readonly: why, auto: why, full: why };
  busy();
  await run;
  assert.ok(t.worked(start).filter((a) => a === 'gemini').length === 1, 'not again after that');
});

// ---------- The extension host: each tab keeps its own pick ----------

type Web = ReturnType<typeof fakeWebview>;
const latest = (web: Web) => web.posted.filter((m) => m.type === 'state').at(-1)?.state as ViewState;
async function snapshot(web: Web) {
  await web.send({ type: 'ready' });
  return latest(web);
}
const excluded = (s: ViewState) => s.agents.filter((a) => a.excluded).map((a) => a.id);

test('members: tabs keep their own pick; a new tab starts with the last one; a reload brings each back', async (t) => {
  const { sidebar, restore, context, dispose } = startHost();
  t.after(dispose);
  await snapshot(sidebar);
  await until(() => latest(sidebar)?.agents.every((a) => a.installed) || undefined, 'agents installed');
  assert.ok(latest(sidebar).agents.every((a) => !('excluded' in a)), 'without a pick the state is as before');

  // The sidebar picks Codex + Gemini, then moves to an editor tab with its pick.
  await sidebar.send({ type: 'prefs', prefs: { ...PREFS, agents: ['codex', 'gemini'] } });
  assert.deepEqual(excluded(await snapshot(sidebar)), ['claude']);
  const opening = mock.commands.get('harness.openInEditor')!();
  await until(() => sidebar.posted.at(-1)?.type === 'takeDraft' || undefined, 'draft requested');
  await sidebar.send({ type: 'sidebarDraft', draft: { text: '', attachments: [] } });
  await opening;
  const a = mock.panels.at(-1)!;
  assert.deepEqual((await snapshot(a.webview)).prefs.agents, ['codex', 'gemini']);
  assert.deepEqual(excluded(latest(a.webview)), ['claude']);

  await a.webview.send({ type: 'prefs', prefs: { ...PREFS, agents: ['claude', 'codex'] } });
  await a.webview.send({ type: 'newChat' });
  const b = mock.panels.at(-1)!;
  assert.deepEqual((await snapshot(b.webview)).prefs.agents, ['claude', 'codex'], 'a new tab starts with the last pick');
  await b.webview.send({ type: 'prefs', prefs: { ...PREFS, agents: ['claude', 'gemini'] } });
  assert.deepEqual(excluded(await snapshot(a.webview)), ['gemini']);
  assert.deepEqual(excluded(await snapshot(b.webview)), ['codex']);
  assert.deepEqual(context.globalState.get('harness.prefs').agents, ['claude', 'gemini']);
  await sidebar.send({ type: 'prefs', prefs: PREFS });
  assert.equal(context.workspaceState.get('harness.sidebarPrefs').agents, undefined);

  // A reload: each restored tab comes back with the pick it remembered; a malformed one only loses the pick.
  const restored = restore(panelMemory(latest(a.webview).conversation.id, true, { ...PREFS, agents: ['claude', 'codex'] }));
  await restored.done;
  assert.deepEqual(excluded(await snapshot(restored.panel.webview)), ['gemini']);
  const broken = restore({ newChat: true, prefs: { ...PREFS, autonomy: 'full', agents: ['codex', 'codex'] } });
  await broken.done;
  const fresh = await snapshot(broken.panel.webview);
  assert.equal(fresh.prefs.autonomy, 'full');
  assert.equal(fresh.prefs.agents, undefined);
  assert.deepEqual(excluded(fresh), []);

  // A tab whose members were all removed (P01S10) stays without members; a new tab doesn't start from that.
  const gone = restore({ newChat: true, prefs: { ...PREFS, agents: [] } });
  await gone.done;
  assert.deepEqual((await snapshot(gone.panel.webview)).prefs.agents, []);
  await gone.panel.webview.send({ type: 'prefs', picked: 'mode', prefs: { ...PREFS, mode: 'team', agents: [] } });
  assert.equal(context.globalState.get('harness.prefs').mode, 'team');
  assert.equal(context.globalState.get('harness.prefs').agents, undefined, 'new tabs start with everyone');

  // The sidebar's chat loses its members too, then moves to a tab: it keeps the empty pick, the fresh sidebar doesn't.
  await sidebar.send({ type: 'prefs', prefs: { ...PREFS, agents: [] } });
  const moving = mock.commands.get('harness.openInEditor')!();
  await until(() => sidebar.posted.at(-1)?.type === 'takeDraft' || undefined, 'draft requested again');
  await sidebar.send({ type: 'sidebarDraft', draft: { text: '', attachments: [] } });
  await moving;
  assert.deepEqual((await snapshot(mock.panels.at(-1)!.webview)).prefs.agents, []);
  assert.equal((await snapshot(sidebar)).prefs.agents, undefined);
});

test('members: a member removed from the settings leaves no pinned model in the sidebar or in new chats (P01S10)', async (t) => {
  const pins = { models: { qwen: 'old-model', claude: 'opus' }, efforts: { qwen: 'high', claude: 'max' } };
  const globalState = memento();
  const workspaceState = memento();
  await globalState.update('harness.prefs', { ...PREFS, ...pins });
  await workspaceState.update('harness.sidebarPrefs', { ...PREFS, ...pins });
  const { sidebar, dispose } = startHost({ globalState, workspaceState });
  t.after(dispose);
  const restored = (await snapshot(sidebar)).prefs;
  assert.deepEqual([restored.models, restored.efforts], [{ claude: 'opus' }, { claude: 'max' }], 'the sidebar');
  mock.commands.get('harness.newTab')!();
  const fresh = (await snapshot(mock.panels.at(-1)!.webview)).prefs;
  assert.deepEqual([fresh.models, fresh.efforts], [{ claude: 'opus' }, { claude: 'max' }], 'a new chat');
});

test('P01S08C02: only a new chat skips disabled custom picks, without replacing an existing chat or excluded member', async (t) => {
  const globalState = memento(), workspaceState = memento();
  const saved = { ...PREFS, roles: { lead: 'qwen', moderator: 'claude' }, reviewer: 'qwen', agents: ['codex'] };
  await globalState.update('harness.prefs', saved);
  await workspaceState.update('harness.sidebarPrefs', saved);
  const { sidebar, dispose } = startHost({ globalState, workspaceState,
    settings: { 'harness.extraAgents': [{ id: 'qwen', type: 'opencode', label: 'Qwen', enabled: false }] } });
  t.after(dispose);
  assert.equal((await snapshot(sidebar)).prefs.reviewer, 'qwen');
  mock.commands.get('harness.newTab')!();
  const fresh = (await snapshot(mock.panels.at(-1)!.webview)).prefs;
  assert.deepEqual(fresh.roles, { moderator: 'claude' });
  assert.equal(fresh.reviewer, undefined);
  assert.deepEqual(fresh.agents, ['codex']);
});
