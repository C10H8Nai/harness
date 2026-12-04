// Sending ahead while a chat is busy (P01S04C01): who gets the message, when, and with which permissions.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prompts } from '../core/prompts';
import { Router } from '../core/router';
import { AGENT_IDS, messageText, type AgentAdapter, type AgentId, type Autonomy, type Prefs } from '../core/types';
import { ChatSession } from '../host/session';
import { until } from './session-host';

process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'harness-priority-'));
const pkg = require('../../package.json');
const defaults = pkg.contributes.configuration.properties;

const PREFS: Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'full', autopilot: false };

interface Run {
  agent: AgentId;
  prompt: string;
  classifier: boolean;
  autonomy: Autonomy;
  sessionId?: string;
}

const stopped = (signal: AbortSignal) => new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r())));

/**
 * Chats whose agents are stand-ins: every run is recorded, none starts a CLI. `hold(agent)` keeps the agent's next run
 * going until released (or stopped); `holdRouter()` does the same for the classifier, which sees every task as team work.
 */
function team(
  opts: {
    classifier?: 'llm' | 'heuristic';
    replies?: Partial<Record<AgentId, (prompt: string) => string>>;
    /** Shown by the agent's runs before they wait for their release. */
    partial?: Partial<Record<AgentId, string>>;
  } = {},
) {
  const runs: Run[] = [];
  const gates = new Map<AgentId | 'router', Promise<void>>();
  let sessions = 0;
  /** Agents switched off in the settings (or uninstalled) since. */
  const off = new Set<AgentId>();
  const adapters = Object.fromEntries(
    AGENT_IDS.map((id) => [
      id,
      {
        id,
        detect: async () => ({ id, installed: true }),
        async run(req, onEvent, signal) {
          const classifier = !!req.jsonSchema;
          runs.push({ agent: id, prompt: req.prompt, classifier, autonomy: req.autonomy, sessionId: req.sessionId });
          if (!classifier && opts.partial?.[id]) onEvent({ kind: 'text', delta: opts.partial[id]! });
          const key = classifier ? 'router' : id;
          const gate = gates.get(key);
          gates.delete(key);
          if (gate) await Promise.race([gate, stopped(signal)]);
          if (signal.aborted) return { ok: false, text: '', error: 'stopped' };
          if (classifier) return { ok: true, text: '', structured: { tier: 'standard', domain: /essay/.test(req.prompt) ? 'writing' : 'code', needsChanges: false, team: true, reason: 'router' } };
          const text = opts.replies?.[id]?.(req.prompt) ?? `${id}: done`;
          onEvent({ kind: 'text', delta: text });
          return { ok: true, text, sessionId: req.sessionId ?? `${id}-${++sessions}` };
        },
      } satisfies AgentAdapter,
    ]),
  ) as unknown as Record<AgentId, AgentAdapter>;
  const router = new Router(
    () => ({ classifier: opts.classifier ?? 'heuristic', affinity: defaults['harness.routing.affinity'].default, models: defaults['harness.models'].default, strengths: {} }),
    adapters,
    () => tmpdir(),
  );
  const chat = (prefs: Prefs = PREFS) =>
    new ChatSession(
      'panel',
      prefs,
      {
        adapters,
        router,
        log: { info: () => {}, error: () => {} },
        cwd: () => tmpdir(),
        available: () => AGENT_IDS.filter((id) => !off.has(id)),
        limits: () => ({}),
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
  const hold = (key: AgentId | 'router') => {
    let open!: () => void;
    gates.set(key, new Promise<void>((r) => (open = r)));
    return () => open();
  };
  /** Agents started for work since run `from` (the classifier's runs aside). */
  const worked = (from = 0) => runs.slice(from).filter((r) => !r.classifier).map((r) => r.agent);
  return { runs, worked, chat, hold, off };
}

const send = (s: ChatSession, text: string, priority = false) => s.run({ type: 'send', text, prefs: s.prefs, ...(priority && { priority: true }) });
const texts = (s: ChatSession) => s.queue.map((q) => q.text);
const tick = () => new Promise((r) => setTimeout(r, 30));
const notices = (s: ChatSession) => s.orch.conversation.messages.filter((m) => m.role === 'system').map(messageText);

test('priority: Enter queues at the end; sent ahead, an idle member answers now, read-only, beside the running work', async () => {
  const task = (p: string) => p.split('---').at(-1)!;
  const t = team({
    replies: { codex: (p) => (/parser/.test(task(p)) ? 'The parser is fine. @gemini please double-check the tests.' : /warm up/.test(task(p)) ? 'warm-up answer' : 'codex: done') },
  });
  const a = t.chat();
  await send(a, '@codex warm up');
  const release = t.hold('claude');
  void send(a, '@claude refactor the long module');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  const main = a.orch.conversation.messages.find((m) => m.agent === 'claude')!;

  // Nothing queued yet: a handoff, if there were one, would start at once.
  await send(a, '@codex is the parser right?', true);
  const side = a.orch.conversation.messages.find((m) => m.side)!;
  assert.equal(side.status, 'done');
  const question = a.orch.conversation.messages.find((m) => m.id === side.replyTo)!;
  assert.equal(messageText(question), '@codex is the parser right?', 'the answer replies to the question sent ahead');
  const run = t.runs.filter((r) => r.agent === 'codex')[1];
  assert.equal(run.autonomy, 'readonly', 'read-only though the chat has full access');
  assert.equal(run.sessionId, undefined, 'a session of its own');
  assert.match(run.prompt, /refactor the long module/, 'it sees the chat so far');
  assert.match(run.prompt, /warm-up answer/, 'its own replies too: they are not in this session');
  assert.equal(a.orch.conversation.sessions.codex?.id, 'codex-1', 'and keeps none: Codex\'s own session is untouched');
  assert.equal(a.prefs.autonomy, 'full', 'the chat keeps its permissions');
  assert.equal(main.status, 'streaming', 'Claude goes on');
  await tick();
  assert.ok(!t.worked().includes('gemini'), 'the answer mentions Gemini: no handoff');

  // Retried, a side answer stays one.
  const before = t.runs.length;
  await a.run({ type: 'rerun', id: side.id, stronger: false });
  const retry = t.runs.slice(before).find((r) => r.agent === 'codex')!;
  assert.equal(retry.autonomy, 'readonly');
  assert.equal(retry.sessionId, undefined);
  await tick();
  assert.ok(!t.worked().includes('gemini'), 'nor after a retry');

  await send(a, '@codex X');
  assert.deepEqual(texts(a), ['@codex X'], 'a plain send while busy waits at the end');
  await send(a, '@codex and the parser tests?', true);
  assert.deepEqual(texts(a), ['@codex X'], 'answered aside: nothing left the queue early');
  await send(a, '@codex Y');
  assert.deepEqual(texts(a), ['@codex X', '@codex Y'], 'the next plain send waits at the end again');

  release();
  await until(() => !a.orch.running && !a.queue.length, 'the queue ran');
  assert.equal(main.status, 'done');
  assert.deepEqual(t.worked(), ['codex', 'claude', 'codex', 'codex', 'codex', 'codex', 'codex'], 'X and Y ran after Claude, once each');
  const [, x] = t.runs.filter((r) => r.agent === 'codex' && r.autonomy === 'full');
  assert.equal(x.sessionId, 'codex-1', 'X resumes Codex\'s session');
  assert.match(x.prompt, /The parser is fine/, 'which hears of the side answer it never saw');
});

test('priority: a busy recipient, or several, get the message first after this turn, by ID; members who left are told about', async () => {
  const t = team();
  const a = t.chat();
  const release = t.hold('claude');
  void send(a, '@claude refactor the long module');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@codex X');
  await send(a, '@codex Y');

  await send(a, '@claude use a Result type instead', true);
  await send(a, '@codex @gemini both have a look', true);
  assert.deepEqual(
    a.queue.map((q) => [q.text, q.priority ?? false, q.to]),
    [
      ['@claude use a Result type instead', true, ['claude']],
      ['@codex @gemini both have a look', true, ['codex', 'gemini']],
      ['@codex X', false, undefined],
      ['@codex Y', false, undefined],
    ],
    'sent ahead, in the order sent, before the waiting ones',
  );
  assert.deepEqual(t.worked(), ['claude'], 'nobody started: the busy one and the pair wait whole');

  a.setPrefs({ ...PREFS, agents: ['claude', 'codex'] });
  release();
  await until(() => !a.orch.running && !a.queue.length, 'the queue ran');
  assert.deepEqual(t.worked(), ['claude', 'claude', 'codex', 'codex', 'codex'], 'the correction, the pair without Gemini, X, Y');
  assert.match(t.runs.filter((r) => r.agent === 'claude')[1].prompt, /use a Result type instead/);
  const users = a.orch.conversation.messages.filter((m) => m.role === 'user').map(messageText);
  assert.deepEqual(users, ['@claude refactor the long module', '@claude use a Result type instead', '@codex @gemini both have a look', '@codex X', '@codex Y']);
  assert.ok(notices(a).some((n) => /gemini/i.test(n)), 'Gemini left the chat: said so');
});

test('priority: everyone named and gone, the message is skipped with the reason and the queue goes on', async () => {
  const t = team();
  const a = t.chat();
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@gemini look at this', true);
  await send(a, '@codex X');
  assert.deepEqual(texts(a), ['@codex X'], 'Gemini is idle: it answered at once');
  assert.deepEqual(t.worked(), ['claude', 'gemini']);

  const hold2 = t.hold('codex');
  void send(a, '@codex first', true); // idle Codex: a side question, held
  await until(() => t.worked().filter((x) => x === 'codex').length === 1, 'Codex answering');
  await send(a, '@codex second', true);
  assert.deepEqual(a.queue[0].to, ['codex'], 'busy now: first in line');
  a.setPrefs({ ...PREFS, agents: ['claude', 'gemini'] });
  hold2();
  release();
  await until(() => !a.orch.running && !a.queue.length, 'the queue ran');
  assert.deepEqual(t.worked(), ['claude', 'gemini', 'codex'], 'nobody else took the second one; X was for Codex too');
  assert.ok(notices(a).filter((n) => /codex/i.test(n)).length >= 2, 'both told why');
});

test('priority: without a mention the router picks one member, never a team plan; cancelling or stopping starts nobody', async () => {
  const t = team({ classifier: 'llm' });
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');

  await send(a, 'what does this function return?', true);
  assert.deepEqual(t.worked(), ['claude', 'codex'], 'code work: Codex, idle, answers');
  assert.equal(t.runs.filter((r) => !r.classifier).at(-1)!.autonomy, 'readonly');
  assert.ok(!t.runs.some((r) => /team-plan/.test(r.prompt)), 'the router said team: no plan');

  // Removed while the router chooses.
  const router = t.hold('router');
  const pending = send(a, 'and the error handling?', true);
  await until(() => t.runs.filter((r) => r.classifier).length === 2, 'router asked');
  assert.deepEqual(a.queue.map((q) => [q.text, q.priority, q.to]), [['and the error handling?', true, undefined]], 'shown first while choosing');
  await a.run({ type: 'unqueue', index: 0 });
  router();
  await pending;
  await tick();
  assert.deepEqual(t.worked(), ['claude', 'codex'], 'removed: nobody starts');

  // Stopped while the router chooses.
  t.hold('router');
  const stoppedSend = send(a, 'one more thing', true);
  await until(() => t.runs.filter((r) => r.classifier).length === 3, 'router asked');
  await a.run({ type: 'stop' });
  await stoppedSend;
  await until(() => !a.orch.running, 'stopped');
  await tick();
  assert.deepEqual(t.worked(), ['claude', 'codex'], 'stopped: nobody starts');
  assert.ok(!a.orch.conversation.messages.some((m) => m.role === 'user' && messageText(m) === 'one more thing'));
  release();
});

test('priority: a name outside the chat is refused on the spot; an idle chat, or another one, sends as usual', async () => {
  const t = team();
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  const b = t.chat({ ...PREFS, autonomy: 'auto' });
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@codex Z');

  await send(a, '@gemini what do you think?', true);
  assert.deepEqual(t.worked(), ['claude'], 'nobody starts');
  assert.deepEqual(texts(a), ['@codex Z'], 'nothing queued');
  const asked = a.orch.conversation.messages.find((m) => messageText(m) === '@gemini what do you think?')!;
  assert.ok(a.orch.conversation.messages.some((m) => m.role === 'system' && m.replyTo === asked.id && /gemini/i.test(messageText(m))), 'the reason under it');

  // Chat B is idle: sending ahead there is a plain send with B's permissions; A is untouched.
  await send(b, '@gemini hello', true);
  const run = t.runs.at(-1)!;
  assert.equal(run.agent, 'gemini');
  assert.equal(run.autonomy, 'auto');
  assert.ok(run.sessionId === undefined && b.orch.conversation.sessions.gemini, 'its usual session, kept');
  assert.ok(!b.orch.conversation.messages.some((m) => m.side));
  assert.deepEqual(texts(a), ['@codex Z']);
  assert.ok(a.orch.running);
  release();
  await until(() => !a.orch.running && !a.queue.length, 'A done');
});

test('priority: the router\'s pick, busy, waits first in line and then goes to that one without routing again', async () => {
  const t = team({ classifier: 'llm' });
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@codex X');
  await send(a, 'polish the essay wording', true);
  assert.deepEqual(
    a.queue.map((q) => [q.text, q.to]),
    [
      ['polish the essay wording', ['claude']],
      ['@codex X', undefined],
    ],
    'writing: Claude, busy',
  );
  const routed = t.runs.filter((r) => r.classifier).length;
  release();
  await until(() => !a.orch.running && !a.queue.length, 'the queue ran');
  assert.deepEqual(t.worked(), ['claude', 'claude', 'codex']);
  assert.equal(t.runs.filter((r) => r.classifier).length, routed, 'not routed again');
  const turn = t.runs.filter((r) => r.agent === 'claude' && !r.classifier)[1];
  assert.match(turn.prompt, /polish the essay wording/);
  assert.equal(turn.autonomy, 'full', 'its turn, with the chat\'s permissions');
});

test('priority: recipients switched off meanwhile are skipped with the reason, not replaced', async () => {
  const t = team();
  const a = t.chat();
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  const hold = t.hold('codex');
  void send(a, '@codex first', true);
  await until(() => t.worked().includes('codex'), 'Codex answering aside');
  await send(a, '@codex @gemini both have a look', true);
  assert.deepEqual(a.queue[0].to, ['codex', 'gemini']);
  t.off.add('codex');
  t.off.add('gemini');
  hold();
  release();
  await until(() => !a.orch.running && !a.queue.length, 'the queue ran');
  assert.deepEqual(t.worked(), ['claude', 'codex'], 'nobody else took it');
  assert.ok(notices(a).some((n) => /codex/i.test(n) && /gemini/i.test(n)), 'both named in the reason');
});

// ---------- Review, round 1 ----------

test('priority (review 1): removed while the router chooses, the plain message behind it still runs', async () => {
  const t = team({ classifier: 'llm' });
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@codex X');
  const router = t.hold('router');
  const pending = send(a, 'and the error handling?', true);
  await until(() => t.runs.some((r) => r.classifier), 'router asked');
  await a.run({ type: 'unqueue', index: 0 });
  release();
  await until(() => a.orch.conversation.messages.find((m) => m.agent === 'claude')?.status === 'done', 'Claude done');
  await tick();
  assert.deepEqual(texts(a), ['@codex X'], 'the router is still choosing: X waits');
  router();
  await pending;
  await until(() => !a.orch.running && !a.queue.length, 'X ran');
  assert.deepEqual(t.worked(), ['claude', 'codex']);
});

test('priority (review 2): a handoff to someone answering aside waits for that answer, then runs as a regular turn', async () => {
  const t = team({ replies: { claude: (p) => (/implement/.test(p.split('---').at(-1)!) ? 'Done. @codex please review.' : 'claude: done') } });
  const a = t.chat();
  const releaseClaude = t.hold('claude');
  void send(a, '@claude implement the parser');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  const releaseCodex = t.hold('codex');
  void send(a, '@codex quick question', true);
  await until(() => t.worked().includes('codex'), 'Codex answering aside');
  releaseClaude();
  await until(() => a.orch.conversation.messages.find((m) => m.agent === 'claude')?.status === 'done', 'Claude done');
  await tick();
  assert.deepEqual(t.worked(), ['claude', 'codex'], 'the handoff waits');
  assert.ok(!notices(a).some((n) => /codex/i.test(n)), 'no "busy, skipped" notice');
  releaseCodex();
  await until(() => !a.orch.running, 'all done');
  assert.deepEqual(t.worked(), ['claude', 'codex', 'codex'], 'then Codex takes the turn');
  const turn = t.runs.filter((r) => r.agent === 'codex')[1];
  assert.equal(turn.autonomy, 'full');
  assert.match(turn.prompt, /please review/);
});

test('priority (review 3): everyone sent ahead means those in the chat then, the moderator included', async () => {
  const t = team();
  const a = t.chat({ ...PREFS, agents: ['codex', 'gemini'] });
  const release = t.hold('codex');
  void send(a, '@codex long work');
  await until(() => t.worked().includes('codex'), 'Codex at work');
  await send(a, '@all compare the two parsers', true);
  assert.deepEqual(a.queue.map((q) => q.to), [['codex', 'gemini']]);
  a.setPrefs({ ...PREFS, agents: ['claude', 'codex', 'gemini'] });
  release();
  await until(() => !a.orch.running && !a.queue.length, 'done');
  assert.ok(a.orch.conversation.messages.some((m) => m.kind === 'synthesis' && m.status === 'done'), 'summarized');
  assert.ok(!t.worked().includes('claude'), 'Claude joined later: neither asked nor the moderator');
});

test('priority (review 4): two names are several even when one is not in the chat: first in line, not answered aside', async () => {
  const t = team();
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@codex @gemini both have a look', true);
  assert.deepEqual(a.queue.map((q) => q.to), [['codex']]);
  assert.deepEqual(t.worked(), ['claude'], 'Codex did not answer aside');
  release();
  await until(() => !a.orch.running && !a.queue.length, 'done');
  assert.deepEqual(t.worked(), ['claude', 'codex']);
  assert.ok(notices(a).some((n) => /gemini/i.test(n)), 'Gemini is not in this chat: said so');
});

test('priority (review 5): a side question sees what a reply still running has shown so far', async () => {
  const t = team({ partial: { claude: 'Step 1: switch the parser to a Result type.' } });
  const a = t.chat();
  const release = t.hold('claude');
  void send(a, '@claude refactor the parser');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@codex is what Claude just wrote right?', true);
  const run = t.runs.find((r) => r.agent === 'codex')!;
  assert.match(run.prompt, /switch the parser to a Result type/);
  assert.ok(run.prompt.includes(prompts().context.live), 'marked as still running');
  release();
  await until(() => !a.orch.running, 'done');
});

test('priority (review 5): other runs still see finished replies only', async () => {
  const t = team({ partial: { gemini: 'Draft: the cache sits in front of the parser.' } });
  const a = t.chat();
  await send(a, '@codex write the parser tests');
  const answer = a.orch.conversation.messages.find((m) => m.agent === 'codex')!;
  const release = t.hold('gemini');
  void send(a, '@gemini design the cache');
  await until(() => t.worked().includes('gemini'), 'Gemini at work');
  await a.run({ type: 'review', id: answer.id });
  const review = t.runs.filter((r) => !r.classifier).at(-1)!;
  assert.ok(review.agent !== 'gemini' && review.agent !== 'codex', 'a third agent reviews');
  assert.match(review.prompt, /write the parser tests/);
  assert.ok(!review.prompt.includes('the cache sits in front'), 'Gemini is still writing: not shown');
  release();
  await until(() => !a.orch.running, 'done');
});

// ---------- A queued message sent ahead after all (P01S04 D5) ----------

test('priority (D5): a queued message sent ahead follows the same rules; the others keep their order', async () => {
  const t = team();
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@codex X');
  await send(a, '@claude Y');
  await send(a, 'Z: debug the failing test');
  await send(a, '@claude V');
  await send(a, '@codex W', true); // idle Codex: answered aside, never queued
  assert.deepEqual(texts(a), ['@codex X', '@claude Y', 'Z: debug the failing test', '@claude V']);
  const ahead = (text: string) => a.run({ type: 'sendQueued', id: a.queue.find((q) => q.text === text)!.id });

  await ahead('@codex X');
  assert.deepEqual(texts(a), ['@claude Y', 'Z: debug the failing test', '@claude V'], 'X left the queue');
  const x = t.runs.filter((r) => r.agent === 'codex').at(-1)!;
  assert.match(x.prompt, /@codex X/);
  assert.equal(x.autonomy, 'readonly', 'Codex is idle: answered aside');

  await ahead('@claude Y');
  assert.deepEqual(
    a.queue.map((q) => [q.text, q.priority ?? false, q.to]),
    [
      ['@claude Y', true, ['claude']],
      ['Z: debug the failing test', false, undefined],
      ['@claude V', false, undefined],
    ],
    'Claude is busy: Y first in line',
  );
  await ahead('@claude Y');
  assert.deepEqual(texts(a), ['@claude Y', 'Z: debug the failing test', '@claude V'], 'already ahead: nothing changes');

  // No mention: the router picks (code work: Codex, idle), who answers it once, aside.
  const codex = t.runs.filter((r) => r.agent === 'codex').length;
  await ahead('Z: debug the failing test');
  const z = t.runs.filter((r) => r.agent === 'codex');
  assert.equal(z.length, codex + 1);
  assert.match(z.at(-1)!.prompt, /Z: debug the failing test/);
  assert.equal(z.at(-1)!.autonomy, 'readonly');
  assert.deepEqual(texts(a), ['@claude Y', '@claude V'], 'the others keep their order');

  const before = t.worked().length;
  release();
  await until(() => !a.orch.running && !a.queue.length, 'the queue ran');
  assert.deepEqual(t.worked().slice(before), ['claude', 'claude'], 'Y right after the turn, then V');
  assert.ok(!t.runs.slice(-2).some((r) => /Z: debug/.test(r.prompt.split('---').at(-1)!)), 'Z only once');
});

test('priority (D5): the arrow acts on the message it sits on, even if the queue moved meanwhile', async () => {
  const t = team();
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@codex A');
  await send(a, '@codex B');
  await send(a, '@codex C');
  const [, b] = a.queue; // what the view shows: A, B, C
  const holdCodex = t.hold('codex');
  release();
  await until(() => t.worked().filter((x) => x === 'codex').length === 1, 'A left the queue and runs');
  assert.deepEqual(texts(a), ['@codex B', '@codex C']);
  await a.run({ type: 'sendQueued', id: b.id }); // the click on B's arrow, rendered before A left
  assert.deepEqual(
    a.queue.map((q) => [q.text, q.priority ?? false]),
    [
      ['@codex B', true],
      ['@codex C', false],
    ],
    'B, the one clicked, goes first (Codex is busy with A)',
  );
  const gone = a.queue[1].id;
  holdCodex();
  await until(() => !a.orch.running && !a.queue.length, 'the queue ran');
  await a.run({ type: 'sendQueued', id: gone });
  assert.equal(t.worked().length, 4, 'a message no longer queued is left alone');
});
