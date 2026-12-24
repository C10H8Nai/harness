// Sending ahead while a chat is busy (P01S04C01): who gets the message, when, and with which permissions.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setLooks } from '../core/appearance';
import { usable } from '../core/members';
import { prompts } from '../core/prompts';
import { roleAccess } from '../core/roles';
import { registerMembers } from '../core/roster';
import { messageText, type AgentId, type AgentLimits, type AgentView, type Prefs } from '../core/types';
import type { ChatSession } from '../host/session';
import { t as i18n } from '../i18n';
import { draftRecipients, inChat, nextFollow, pickBlocked } from '../webview/util';
import { until } from './session-host';
import { notices, PREFS, send, team, texts, tick } from './stand-in-team';

process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'harness-priority-'));

test('mentions: dispatch only to the requested panel member and preserve the private chat queue', async () => {
  const t = team({ replies: { codex: () => 'See src/@team/ui and https://example.org/?to=@claude.' } });
  const chat = t.chat();
  const request = '請@codex看一下 node_modules/@team/ui/index.ts 和 `@gemini`';
  const release = t.hold('codex');
  const first = send(chat, request);
  await until(() => t.worked().length > 0, 'first dispatch');
  try {
    assert.deepEqual(t.worked(), ['codex']);
    assert.ok(t.runs[0].prompt.includes(request), 'send the unchanged request');
    assert.deepEqual(await chat.orch.recipients(request, PREFS), { to: ['codex'], one: true, together: ['codex'] });
    await chat.run({ type: 'send', text: '@claude `@gemini`', prefs: PREFS, phone: true }, true);
  } finally {
    release();
    await first;
  }
  await until(() => !chat.orch.running && chat.queue.length === 0, 'phone request finished');
  assert.deepEqual(t.worked(), ['codex', 'claude', 'gemini']);
  await send(chat, request);
  assert.deepEqual(t.worked(), ['codex', 'claude', 'gemini', 'codex']);
});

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

test('priority (D6): a busy recipient gets it under its work, not queued, and reads it right after; idle ones named with it answer aside', async () => {
  const t = team();
  const a = t.chat();
  const release = t.hold('claude');
  void send(a, '@claude refactor the long module');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  const work = a.orch.conversation.messages.find((m) => m.agent === 'claude')!;
  await send(a, '@codex X');
  await send(a, '@codex Y');

  await send(a, '@claude use a Result type instead', true);
  assert.deepEqual(texts(a), ['@codex X', '@codex Y'], 'the queue keeps the plain ones only');
  assert.deepEqual(
    a.orch.conversation.followups?.map((f) => [f.text, f.agent, f.work]),
    [['@claude use a Result type instead', 'claude', work.id]],
    'hanging under Claude\'s work',
  );
  assert.deepEqual(t.worked(), ['claude'], 'no run started for it');

  await send(a, '@codex @gemini both have a look', true);
  assert.deepEqual([...t.worked()].sort(), ['claude', 'codex', 'gemini'], 'both idle: answered at once');
  const asked = a.orch.conversation.messages.filter((m) => m.role === 'user' && messageText(m) === '@codex @gemini both have a look');
  assert.equal(asked.length, 1, 'one message for both');
  const sides = a.orch.conversation.messages.filter((m) => m.side);
  assert.deepEqual(sides.map((m) => [m.replyTo, m.status]), [[asked[0].id, 'done'], [asked[0].id, 'done']]);
  assert.ok(t.runs.filter((r) => r.agent !== 'claude' && !r.classifier).every((r) => r.autonomy === 'readonly'), 'read-only');
  assert.deepEqual(texts(a), ['@codex X', '@codex Y']);

  release();
  await until(() => !a.orch.running && !a.queue.length, 'the queue ran');
  assert.deepEqual(t.worked().slice(3), ['claude', 'codex', 'codex'], 'the correction right after the turn, then X, Y');
  const read = t.runs.filter((r) => r.agent === 'claude')[1];
  assert.match(read.prompt, /use a Result type instead/);
  assert.ok(read.sessionId && read.sessionId === a.orch.conversation.sessions.claude?.id, 'Claude\'s own session');
  assert.equal(read.autonomy, 'full', 'with the permissions of its turn');
  const users = a.orch.conversation.messages.filter((m) => m.role === 'user').map(messageText);
  assert.deepEqual(
    users,
    ['@claude refactor the long module', '@codex @gemini both have a look', '@claude use a Result type instead', '@codex X', '@codex Y'],
    'in the chat once read, before X and Y',
  );
  assert.equal(a.orch.conversation.followups, undefined);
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
  const side = a.orch.conversation.messages.find((m) => m.agent === 'codex' && m.side)!;
  assert.deepEqual(a.orch.conversation.followups?.map((f) => [f.agent, f.work]), [['codex', side.id]], 'busy answering aside: it hangs under that answer');
  a.setPrefs({ ...PREFS, agents: ['claude', 'gemini'] });
  hold2();
  release();
  await until(() => !a.orch.running && !a.queue.length, 'the queue ran');
  assert.deepEqual(t.worked(), ['claude', 'gemini', 'codex'], 'nobody else took the second one; X was for Codex too');
  assert.ok(notices(a).filter((n) => /codex/i.test(n)).length >= 2, 'both told why');
});

test('priority: without a mention the router picks one member, never a team plan; taking back or stopping starts nobody', async () => {
  const t = team({ classifier: 'llm' });
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');

  await send(a, 'what does this function return?', true);
  assert.deepEqual(t.worked(), ['claude', 'codex'], 'code work: Codex, idle, answers');
  assert.equal(t.runs.filter((r) => !r.classifier).at(-1)!.autonomy, 'readonly');
  assert.ok(!t.runs.some((r) => /team-plan/.test(r.prompt)), 'the router said team: no plan');

  // Taken back while the router chooses.
  const router = t.hold('router');
  const pending = send(a, 'and the error handling?', true);
  await until(() => t.runs.filter((r) => r.classifier).length === 2, 'router asked');
  assert.deepEqual(a.orch.conversation.followups?.map((f) => [f.text, f.agent]), [['and the error handling?', undefined]], 'shown while choosing');
  assert.deepEqual(texts(a), [], 'not in the queue');
  await a.run({ type: 'retract', id: a.orch.conversation.followups![0].id });
  router();
  await pending;
  await tick();
  assert.deepEqual(t.worked(), ['claude', 'codex'], 'taken back: nobody starts');
  assert.deepEqual(a.orch.returned.map((r) => r.text), ['and the error handling?'], 'back to the input');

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
  assert.deepEqual(a.orch.returned.map((r) => r.text), ['and the error handling?', 'one more thing'], 'back to the input too');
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

test('priority (D6): the router\'s pick, busy, gets it under its work and reads it after its turn without routing again', async () => {
  const t = team({ classifier: 'llm' });
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@codex X');
  await send(a, 'polish the essay wording', true);
  assert.deepEqual(texts(a), ['@codex X'], 'not in the queue');
  assert.deepEqual(a.orch.conversation.followups?.map((f) => f.agent), ['claude'], 'writing: Claude, busy');
  const routed = t.runs.filter((r) => r.classifier).length;
  release();
  await until(() => !a.orch.running && !a.queue.length, 'the queue ran');
  assert.deepEqual(t.worked(), ['claude', 'claude', 'codex']);
  assert.equal(t.runs.filter((r) => r.classifier).length, routed, 'not routed again');
  const turn = t.runs.filter((r) => r.agent === 'claude' && !r.classifier)[1];
  assert.match(turn.prompt, /polish the essay wording/);
  assert.equal(turn.autonomy, 'full', 'with the permissions of Claude\'s turn');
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
  await send(a, '@codex @claude both have a look', true);
  assert.deepEqual(a.orch.conversation.followups?.map((f) => f.agent), ['claude', 'codex'], 'both busy: a copy each');
  t.off.add('codex');
  t.off.add('claude');
  hold();
  release();
  await until(() => !a.orch.running && !a.queue.length, 'the queue ran');
  assert.deepEqual(t.worked(), ['claude', 'codex'], 'nobody else took it');
  assert.ok(notices(a).some((n) => /codex/i.test(n)) && notices(a).some((n) => /claude/i.test(n)), 'each one\'s reason');
});

// ---------- Review, round 1 ----------

test('priority (review 1): taken back while the router chooses, the plain message behind it still runs', async () => {
  const t = team({ classifier: 'llm' });
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@codex X');
  const router = t.hold('router');
  const pending = send(a, 'and the error handling?', true);
  await until(() => t.runs.some((r) => r.classifier), 'router asked');
  await a.run({ type: 'retract', id: a.orch.conversation.followups![0].id });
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

test('priority (D7 a): everyone sent ahead means those in the chat then: the idle answer aside, the busy read it after their turn', async () => {
  const t = team();
  const a = t.chat({ ...PREFS, agents: ['codex', 'gemini'] });
  const release = t.hold('codex');
  void send(a, '@codex long work');
  await until(() => t.worked().includes('codex'), 'Codex at work');
  await send(a, '@all compare the two parsers', true);
  const asked = a.orch.conversation.messages.find((m) => m.role === 'user' && messageText(m) === '@all compare the two parsers')!;
  assert.deepEqual(a.orch.conversation.followups?.map((f) => [f.agent, f.posted]), [['codex', asked.id]], 'Codex, busy, has it hanging');
  assert.equal(t.runs.find((r) => r.agent === 'gemini')!.autonomy, 'readonly', 'Gemini, idle, answered aside');
  assert.deepEqual(texts(a), []);
  a.setPrefs({ ...PREFS, agents: ['claude', 'codex', 'gemini'] });
  release();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual(t.worked(), ['codex', 'gemini', 'codex'], 'Codex read it after its turn');
  const reply = a.orch.conversation.messages.at(-1)!;
  assert.deepEqual([reply.agent, reply.replyTo], ['codex', asked.id], 'replying to the same message');
  assert.equal(a.orch.conversation.messages.filter((m) => messageText(m) === '@all compare the two parsers').length, 1, 'shown once');
  assert.ok(!t.worked().includes('claude'), 'Claude joined later: not asked');
  assert.ok(!a.orch.conversation.messages.some((m) => m.kind === 'synthesis'), 'no brainstorm: each answers on their own');
});

test('priority (review 4, D7 a): two names, one outside the chat: the member answers aside, the other is told about', async () => {
  const t = team();
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@codex @gemini both have a look', true);
  assert.deepEqual(t.worked(), ['claude', 'codex']);
  assert.equal(t.runs.at(-1)!.autonomy, 'readonly', 'Codex, idle, answered aside');
  assert.deepEqual(texts(a), []);
  assert.ok(notices(a).some((n) => /gemini/i.test(n)), 'Gemini is not in this chat: said so');
  release();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual(t.worked(), ['claude', 'codex'], 'nothing left for after the turn');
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

  const y = a.queue.find((q) => q.text === '@claude Y')!.id;
  await ahead('@claude Y');
  assert.deepEqual(texts(a), ['Z: debug the failing test', '@claude V'], 'Claude is busy: Y left the queue');
  assert.deepEqual(a.orch.conversation.followups?.map((f) => [f.text, f.agent]), [['@claude Y', 'claude']], 'hanging under Claude\'s work');
  await a.run({ type: 'sendQueued', id: y });
  assert.deepEqual(texts(a), ['Z: debug the failing test', '@claude V'], 'clicked again: nothing changes');
  assert.equal(a.orch.conversation.followups?.length, 1);

  // No mention: the router picks (code work: Codex, idle), who answers it once, aside.
  const codex = t.runs.filter((r) => r.agent === 'codex').length;
  await ahead('Z: debug the failing test');
  const z = t.runs.filter((r) => r.agent === 'codex');
  assert.equal(z.length, codex + 1);
  assert.match(z.at(-1)!.prompt, /Z: debug the failing test/);
  assert.equal(z.at(-1)!.autonomy, 'readonly');
  assert.deepEqual(texts(a), ['@claude V'], 'the others keep their order');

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
  assert.deepEqual(texts(a), ['@codex C'], 'B, the one clicked, left the queue');
  assert.deepEqual(a.orch.conversation.followups?.map((f) => [f.text, f.agent]), [['@codex B', 'codex']], 'Codex is busy with A: B hangs under it');
  const gone = a.queue[0].id;
  holdCodex();
  await until(() => !a.orch.running && !a.queue.length, 'the queue ran');
  await a.run({ type: 'sendQueued', id: gone });
  assert.equal(t.worked().length, 4, 'a message no longer queued is left alone');
});

test('priority (D9): the close button takes a queued message back to the input, by ID; it never runs', async () => {
  const t = team();
  const a = t.chat();
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@codex X');
  await send(a, '@gemini Y');
  const y = a.queue[1];
  await a.run({ type: 'unqueue', id: y.id });
  await a.run({ type: 'unqueue', id: y.id }); // a second click on an item already gone
  assert.deepEqual(texts(a), ['@codex X']);
  assert.deepEqual(a.orch.returned.map((r) => r.text), ['@gemini Y'], 'back to the input, once');
  release();
  await until(() => !a.orch.running && !a.queue.length, 'done');
  assert.deepEqual(t.worked(), ['claude', 'codex'], 'Y never ran');
});

test('handoffs: a side answer delays the handoff visibly; later user messages go first, without escalating access', async () => {
  const t = team({ replies: { codex: () => 'Done. @claude review the patch.' } });
  const a = t.chat();
  const finish = t.hold('codex');
  void send(a, '@codex implement');
  await until(() => t.worked().length === 1, 'working');
  const answer = t.hold('claude');
  void send(a, '@claude quick question', true);
  await until(() => t.worked().length === 2, 'aside');
  finish();
  await until(() => !!a.queue[0]?.handoff, 'visible handoff');
  assert.match(a.queue[0].text, /Claude.*Codex/i);
  a.setPrefs({ ...a.prefs, autonomy: 'readonly' });
  await send(a, '@gemini first');
  await send(a, '@gemini second');
  assert.deepEqual(texts(a).slice(0, 2), ['@gemini first', '@gemini second']);
  answer();
  await until(() => !a.orch.running && !a.queue.length, 'drained');
  assert.deepEqual(t.worked(), ['codex', 'claude', 'gemini', 'gemini', 'claude']);
  assert.equal(t.runs.at(-1)!.autonomy, 'readonly');
  assert.match(t.runs.at(-1)!.prompt, /review the patch/);
  assert.deepEqual(t.overlaps, []);
});

test('handoffs: while a user message runs, cancel one recipient without promoting it or returning synthetic text', async () => {
  const t = team({ replies: { codex: () => 'Done. @claude @gemini review it.' } });
  const a = t.chat();
  const finish = t.hold('codex');
  void send(a, '@codex implement');
  await until(() => t.worked().length === 1, 'working');
  const answer = t.hold('claude');
  await send(a, '@claude my message');
  finish();
  await until(() => a.queue.length === 2 && t.worked().length === 2, 'queued behind user');
  const item = a.queue.find((q) => /Claude/i.test(q.text))!;
  await a.run({ type: 'sendQueued', id: item.id });
  assert.equal(a.queue.length, 2);
  await a.run({ type: 'unqueue', id: item.id });
  assert.equal(a.queue.length, 1);
  assert.deepEqual(a.orch.returned, []);
  answer();
  await until(() => !a.orch.running && !a.queue.length, 'drained');
  assert.deepEqual(t.worked(), ['codex', 'claude', 'gemini']);
});

test('handoffs: stopping on the desktop prevents a finished member relaying; a phone stop keeps its behavior', async () => {
  for (const phone of [false, true]) {
    const t = team({ replies: { codex: () => 'Done. @gemini review it.' } });
    const a = t.chat();
    t.hold('claude');
    const work = send(a, '@codex @claude implement');
    await until(() => a.orch.conversation.messages.some((m) => m.agent === 'codex' && m.status === 'done') && t.worked().includes('claude'), 'one done');
    await a.run({ type: 'stop' }, phone);
    await work;
    assert.equal(t.worked().includes('gemini'), phone);
    assert.equal(a.queue.length, 0);
    await send(a, '@codex try again');
    assert.equal(t.worked().at(-1), 'gemini');
  }
});

test('guide fix: only addressed side replies flag the blocked handoff, including retries', async () => {
  const t = team({ replies: { codex: (p) => p.includes('check the build') ? '@gemini check it' : '> @gemini\n```\n@claude\n```\n@codex' } });
  const chat = t.chat();
  const release = t.hold('claude');
  const job = send(chat, '@claude keep working');
  await until(() => t.worked().includes('claude'), 'work in progress');
  await send(chat, '@codex quote', true);
  await send(chat, '@codex check the build', true);
  const sides = () => chat.orch.conversation.messages.filter((m) => m.side);
  assert.deepEqual(sides().map((m) => !!m.sideMention), [false, true]);
  await chat.run({ type: 'rerun', id: sides()[1].id, stronger: false });
  assert.ok(sides().at(-1)!.sideMention);
  const runs = t.runs.filter((r) => r.agent === 'codex');
  assert.equal(runs.length, 3);
  assert.ok(runs.every((r) => r.autonomy === 'readonly' && r.prompt.includes(prompts().sideNote)));
  assert.ok(!t.runs[0].prompt.includes(prompts().sideNote));
  assert.ok(!t.worked().includes('gemini'));
  release();
  await job;
});

// ---------- Stopping one member on their own (P01S25C01) ----------

const runOf = (s: ChatSession, agent: AgentId) => s.orch.conversation.messages.filter((m) => m.agent === agent).at(-1)!;
const stopOne = (s: ChatSession, agent: AgentId) => s.run({ type: 'stop', only: [runOf(s, agent).id] });
const count = (list: AgentId[], agent: AgentId) => list.filter((x) => x === agent).length;

test('stop one: the others and the queue go on; a reply that has ended is left alone; the queue follows the last one stopped', async () => {
  const t = team();
  const a = t.chat();
  const release = t.hold('claude');
  t.hold('codex');
  void send(a, '@claude @codex look into it');
  await until(() => t.worked().length === 2, 'both at work');
  await send(a, '@gemini then the docs');
  await stopOne(a, 'codex');
  await until(() => runOf(a, 'codex').status === 'stopped', 'Codex stopped');
  await tick();
  assert.deepEqual([runOf(a, 'claude').status, texts(a)], ['streaming', ['@gemini then the docs']]);
  t.hold('gemini');
  release();
  await until(() => t.worked().includes('gemini'), 'the queue goes on once Claude is done');
  await stopOne(a, 'claude');
  assert.equal(runOf(a, 'claude').status, 'done');

  await send(a, '@claude and the tests');
  await stopOne(a, 'gemini');
  await until(() => !a.orch.running && !a.queue.length, 'the next message follows');
  assert.deepEqual([runOf(a, 'gemini').status, t.worked().at(-1)], ['stopped', 'claude']);
});

test('stop one: of parallel replies only the stopped one starts nobody; in a chain of handoffs the chain ends there', async () => {
  const t = team({
    replies: {
      claude: (p) => (/in parallel/.test(p) ? 'Mine is in. @gemini please review.' : 'Started. @codex please carry on.'),
      codex: (p) => (/a guide/.test(p) ? 'noted' : /in parallel/.test(p) ? 'Mine too. @claude please check.' : 'Carried on. @gemini please review.'),
    },
  });
  const reading = async (a: ChatSession, text: string) => {
    const from = t.runs.length;
    const release = t.hold('codex');
    void send(a, text);
    await until(() => count(t.worked(from), 'codex') === 1, 'Codex at work');
    await send(a, '@codex a guide', true);
    t.hold('codex');
    release();
    await until(() => count(t.worked(from), 'codex') === 2, 'Codex reads the guide');
    await stopOne(a, 'codex');
    await until(() => !a.orch.running, 'done');
    return t.worked(from);
  };
  assert.deepEqual(await reading(t.chat(), '@claude @codex do it in parallel'), ['claude', 'codex', 'codex', 'gemini'], "Claude's handoff goes on, Codex's doesn't");
  assert.deepEqual(await reading(t.chat(), '@claude start the chain'), ['claude', 'codex', 'codex'], 'nobody takes over from Codex');
});

test('stop one: a discussion is summed up from the others', async () => {
  const t = team();
  const a = t.chat({ ...PREFS, mode: 'brainstorm', agents: ['claude', 'codex', 'gemini'] });
  t.hold('codex');
  void send(a, 'ideas for the release');
  await until(() => t.worked().length === 3, 'all three');
  await stopOne(a, 'codex');
  await until(() => !a.orch.running, 'done');
  const sum = a.orch.conversation.messages.find((m) => m.kind === 'synthesis');
  assert.equal(sum?.status, 'done');
  assert.doesNotMatch(t.runs.at(-1)!.prompt, /### Codex/);
});

test('stop one: a guide for that member alone goes back; a shared one stays with the others; one sent while they stop is read next', async () => {
  let gone!: () => void;
  const t = team({ dying: new Promise<void>((r) => (gone = r)) });
  const a = t.chat();
  const release = t.hold('claude');
  t.hold('gemini');
  void send(a, '@claude @gemini sort the test data');
  await until(() => t.worked().length === 2, 'both at work');
  await send(a, '@gemini only for you', true);
  await send(a, '@claude @gemini for both', true);
  await stopOne(a, 'gemini');
  assert.deepEqual(a.orch.returned.map((r) => r.text), ['@gemini only for you']);
  const waiting = () => (a.orch.conversation.followups ?? []).filter((f) => !f.back).map((f) => [f.text, f.agent]);
  assert.deepEqual(waiting(), [['@claude @gemini for both', 'claude']]);
  assert.deepEqual(notices(a), [], 'named once someone has read it: it can still go back (P01S25C03)');

  await send(a, '@gemini do this instead', true);
  assert.deepEqual(waiting().at(-1), ['@gemini do this instead', 'gemini'], 'waits for the process to go');
  gone();
  await until(() => count(t.worked(), 'gemini') === 2, 'read next');
  const read = t.runs.filter((r) => r.agent === 'gemini').at(-1)!;
  assert.match(read.prompt, /do this instead/);
  assert.equal(read.autonomy, 'full', 'a turn like the one stopped, not a side answer');
  release();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual(t.worked(), ['claude', 'gemini', 'gemini', 'claude'], 'Claude reads the shared one once');
  const both = prompts().parallelNote(['Claude', 'Gemini']).trim();
  assert.deepEqual([t.runs[0], t.runs.at(-1)!].map((r) => r.prompt.includes(both)), [true, false], 'Gemini, stopped, is not told of as reading it');
  const shared = a.orch.conversation.messages.filter((m) => m.role === 'user' && /for both/.test(messageText(m)));
  assert.equal(shared.length, 1);
  assert.deepEqual(notices(a), [i18n().notices.guideMissed('Gemini')]);
  assert.equal(a.orch.conversation.messages.find((m) => m.role === 'system')!.replyTo, shared[0].id);
  assert.deepEqual(t.overlaps, []);
});

test('stop one: a guide the CLI is still answering for goes back only once it says it missed it; what is sent after the stop is read', async () => {
  for (const how of ['late', 'unconfirmed', 'missed', 'waiting'] as const) {
    let gone!: () => void;
    const t = team({ steer: { claude: how }, dying: new Promise<void>((r) => (gone = r)) });
    const a = t.chat();
    t.hold('claude');
    void send(a, '@claude sort the test data');
    await until(() => t.worked().length === 1, 'at work');
    await send(a, '@claude before the stop', true);
    await until(() => !!a.orch.conversation.followups?.[0]?.steering, 'being written');
    await stopOne(a, 'claude');
    if (how === 'waiting') assert.equal(a.orch.returned.length, 1, 'never written: back at once (P01S25C03)');
    else assert.deepEqual([a.orch.returned, a.orch.conversation.followups?.[0]?.steering], [[], true], 'nobody knows yet');
    const run = runOf(a, 'claude');
    assert.ok(run.stopping, 'shown as stopping until its process is gone (P01S25C03)');
    assert.equal(a.orch.stopping, false, 'stopping everything stays possible');
    await send(a, '@claude after the stop', true);
    gone();
    await until(() => !a.orch.running, 'done');
    assert.deepEqual([run.status, run.stopping], ['stopped', undefined]);
    const waiting = (a.orch.conversation.followups ?? []).filter((f) => !f.back).map((f) => [f.text, f.unconfirmed]);
    assert.deepEqual(a.orch.returned.map((r) => r.text), how === 'missed' || how === 'waiting' ? ['@claude before the stop'] : [], how);
    assert.deepEqual(waiting, how === 'unconfirmed' ? [['@claude before the stop', true]] : [], how);
    const taken = a.orch.conversation.messages.filter((m) => m.steered).map(messageText);
    assert.deepEqual(taken, how === 'late' ? ['@claude before the stop'] : [], how);
    assert.equal(t.worked().length, 2, 'one more turn');
    assert.match(t.runs[1].prompt, /after the stop/);
    assert.doesNotMatch(t.runs[1].prompt.split('---').at(-1)!, /before the stop/);
  }
});

test('stop one: a guide the others still wait for, taken back after all, is never shown to anyone (P01S25C03)', async () => {
  const t = team({ steer: { codex: 'waiting' } });
  const a = t.chat();
  const release = t.hold('codex');
  t.hold('gemini');
  void send(a, '@codex @gemini sort the test data');
  await until(() => t.worked().length === 2, 'both at work');
  await send(a, '@codex @gemini drop the fixtures', true);
  await stopOne(a, 'gemini');
  await until(() => runOf(a, 'gemini').status === 'stopped', 'Gemini stopped');
  assert.deepEqual(a.orch.conversation.messages.map((m) => m.role), ['user', 'agent', 'agent'], 'not in the chat: nobody has read it yet');
  await a.run({ type: 'retract', id: a.orch.conversation.followups![0].id });
  assert.deepEqual(a.orch.returned.map((r) => r.text), ['@codex @gemini drop the fixtures']);
  release();
  await until(() => !a.orch.running, 'done');
  await send(a, '@codex @claude next');
  await until(() => !a.orch.running, 'next done');
  assert.equal(t.worked().length, 4);
  for (const r of t.runs) assert.doesNotMatch(r.prompt, /drop the fixtures/);
});

test('stop everything: work started meanwhile can be stopped, and a guide for a member still ending is read (P01S25C03)', async () => {
  let gone!: () => void;
  const t = team({ dying: new Promise<void>((r) => (gone = r)) });
  const a = t.chat();
  t.hold('codex');
  void send(a, '@codex sort the test data');
  await until(() => t.worked().length === 1, 'at work');
  await a.run({ type: 'stop' });
  assert.equal(a.orch.stopping, true);
  const release = t.hold('gemini');
  void send(a, '@gemini look this up', true);
  await until(() => t.worked().includes('gemini'), 'Gemini answers aside');
  assert.equal(a.orch.stopping, false, 'Gemini can be stopped');
  await send(a, '@codex only the new ones', true);
  gone();
  await until(() => t.worked().filter((x) => x === 'codex').length === 2, 'Codex reads it');
  assert.match(t.runs.at(-1)!.prompt, /only the new ones/);
  release();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual([a.orch.stopping, a.orch.conversation.followups], [false, undefined]);
});

test('stop one: the window closing meanwhile, what was sent since waits in the chat and starts nobody', async () => {
  let gone!: () => void;
  const t = team({ dying: new Promise<void>((r) => (gone = r)) });
  const a = t.chat();
  t.hold('gemini');
  void send(a, '@gemini sort the test data');
  await until(() => t.worked().length === 1, 'at work');
  await stopOne(a, 'gemini');
  await send(a, '@gemini do this instead', true);
  const closed = a.shutdown();
  gone();
  await closed;
  await until(() => !a.orch.running, 'stopped');
  await tick();
  assert.deepEqual([t.worked(), a.orch.conversation.followups?.map((f) => f.text)], [['gemini'], ['@gemini do this instead']]);
});

test('stop one: a team task stops, the rest of the plan and the check go on, and Autopilot waits for the CEO', async () => {
  const task = (id: string, agent: AgentId, dependsOn: string[] = []) => ({ id, title: id, agent, domain: 'code', tier: 'standard', dependsOn, task: `do ${id}` });
  const planned = (tasks: object[]) => `\n\n\`\`\`team-plan\n${JSON.stringify({ tasks })}\n\`\`\``;
  const verdict = (status: string) => `Checked.\n\n\`\`\`team-status\n{"status": "${status}", "reason": "x"}\n\`\`\``;
  const first = [task('one', 'gemini'), task('two', 'codex'), task('three', 'gemini', ['two']), task('four', 'codex')];
  let checks = 0;
  const t = team({
    maxIterations: 3,
    replies: { claude: (p) => (!p.includes('team-status') ? `Plan.${planned(first)}` : ++checks === 1 ? verdict('continue') + planned([task('again', 'codex')]) : verdict('done')) },
  });
  const a = t.chat({ ...PREFS, mode: 'team', autopilot: true, agents: ['claude', 'codex', 'gemini'] });
  t.hold('codex');
  void send(a, 'build the parser');
  await until(() => t.worked().includes('codex'), 'Codex on two');
  await stopOne(a, 'codex');
  await until(() => !a.orch.running, 'the round ended');
  const statuses = () => a.orch.conversation.messages.filter((m) => m.plan).map((m) => m.plan!.map((x) => x.status));
  assert.deepEqual(statuses(), [['done', 'stopped', 'skipped', 'done'], ['pending']]);
  assert.deepEqual([checks, notices(a)], [1, [i18n().notices.autopilotStopped(i18n().notices.stopByHand)]]);

  await a.run({ type: 'continueTeam', id: a.orch.conversation.messages.find((m) => m.kind === 'report')!.id });
  await until(() => !a.orch.running, 'the next one, on request');
  assert.deepEqual([statuses()[1], checks], [['done'], 2]);
});

// ---------- Whom a message goes to (P01S25C02) ----------

const sendTo = (s: ChatSession, text: string, to: AgentId | AgentId[], priority = false) => s.run({ type: 'send', text, prefs: s.prefs, to: [to].flat(), ...(priority && { priority: true }) });

test('recipient: sent, sent ahead, queued and then sent ahead, a message naming nobody goes to the member shown', async () => {
  const t = team();
  const owned: Prefs = { ...PREFS, roles: { owner: 'claude' } };
  const a = t.chat(owned);
  await sendTo(a, 'and here?', 'codex');
  assert.deepEqual(t.worked(), ['codex'], 'not the owner');
  assert.equal(a.prefs.roles?.owner, 'claude');

  const release = t.hold('claude');
  void send(a, 'sort the test data');
  await until(() => t.worked().length === 2, 'the owner at work');
  await sendTo(a, 'X', 'codex');
  await send(a, 'Y');
  await send(a, '@gemini Z');
  assert.deepEqual(a.queue.map((q) => q.recipients), [['codex'], ['claude'], ['gemini']]);
  await sendTo(a, 'aside', 'codex', true);
  assert.deepEqual([t.worked().at(-1), t.runs.at(-1)!.autonomy], ['codex', 'readonly']);
  await sendTo(a, 'a guide', 'claude', true);
  assert.deepEqual(a.orch.conversation.followups?.map((f) => [f.text, f.agent]), [['a guide', 'claude']]);
  await sendTo(a, 'W', 'gemini');
  await a.run({ type: 'sendQueued', id: a.queue.at(-1)!.id });
  assert.deepEqual(t.worked().slice(2), ['codex', 'gemini'], 'queued, then sent ahead to the same one');

  // Another owner meanwhile changes nothing for what was sent before.
  a.usePrefs({ ...owned, roles: { owner: 'gemini' } });
  const from = t.runs.length;
  release();
  await until(() => !a.orch.running && !a.queue.length, 'done');
  assert.deepEqual(t.worked(from), ['claude', 'codex', 'claude', 'gemini'], 'the guide, X, Y, Z');
});

test('recipient: one who has left the chat is named, and nobody else gets the message', async () => {
  const t = team();
  const a = t.chat();
  const release = t.hold('claude');
  void send(a, '@claude sort the test data');
  await until(() => t.worked().length === 1, 'at work');
  await sendTo(a, 'X', 'codex');
  const without: Prefs = { ...PREFS, agents: ['claude', 'gemini'] };
  a.usePrefs(without);
  await a.run({ type: 'send', text: 'aside', prefs: without, to: ['codex'], priority: true });
  release();
  await until(() => !a.orch.running && !a.queue.length, 'done');
  assert.deepEqual(t.worked(), ['claude']);
  const why = i18n().notices.notMember('Codex');
  assert.deepEqual(notices(a), [why, why]);
});

test('recipient: several named last all get a message naming nobody, and each is told who else did (P01S25C04)', async () => {
  const t = team({ steer: { gemini: 'adopted' } });
  const a = t.chat({ ...PREFS, roles: { owner: 'claude' } });
  const note = (...names: string[]) => prompts().parallelNote(names).trim();
  const both = note('Claude', 'Codex');
  await sendTo(a, 'and here?', ['claude', 'codex']);
  assert.deepEqual([...t.worked()].sort(), ['claude', 'codex']);
  assert.ok(t.runs.every((r) => r.prompt.includes(both)), 'not named in the text, so told');

  // One busy, one idle: the idle one answers aside, the busy one reads it with what was sent to it alone.
  let from = t.runs.length;
  let release = t.hold('claude');
  void send(a, '@claude sort the test data');
  await until(() => t.worked(from).length === 1, 'Claude at work');
  await sendTo(a, 'look at the tests first', ['claude', 'codex'], true);
  assert.deepEqual([t.runs.at(-1)!.agent, t.runs.at(-1)!.autonomy, t.runs.at(-1)!.prompt.includes(both)], ['codex', 'readonly', true]);
  await send(a, '@claude leave the settings alone', true);
  await sendTo(a, 'queued', ['claude', 'codex']);
  assert.deepEqual(a.queue.map((q) => q.recipients), [['claude', 'codex']]);
  release();
  await until(() => !a.orch.running && !a.queue.length, 'done');
  assert.deepEqual(t.worked(from), ['claude', 'codex', 'claude', 'claude', 'codex'], 'work, aside, both guides in one go, the queued one');
  const read = t.runs[from + 2].prompt;
  assert.ok(read.endsWith(`${both}\n[CEO] : look at the tests first\n\n[CEO] : @claude leave the settings alone`), read);

  // Written into the turn in progress. Who is stopped before reading it is no longer among them.
  from = t.runs.length;
  release = t.hold('gemini');
  void send(a, '@gemini sort the test data');
  await until(() => t.worked(from).length === 1, 'Gemini at work');
  await sendTo(a, 'mind the names', ['codex', 'gemini'], true);
  await until(() => t.runs[from].steered.length === 1, 'steered');
  assert.equal(t.runs[from].steered[0], `${prompts().steerNote.trim()}\n${note('Codex', 'Gemini')}\n[CEO] : mind the names`);
  release();
  await until(() => !a.orch.running, 'done');
});

test('recipient: of several, one who has left is named and the others get it, queued or then sent ahead; all gone, nobody does (P01S25C04)', async () => {
  const owned: Prefs = { ...PREFS, roles: { owner: 'gemini' } };
  const why = i18n().notices.notMember;
  for (const ahead of [false, true]) {
    const t = team();
    const a = t.chat(owned);
    const release = t.hold('claude');
    void send(a, '@claude sort the test data');
    await until(() => t.worked().length === 1, 'at work');
    await sendTo(a, 'X', ['claude', 'codex']);
    a.usePrefs({ ...owned, agents: ['claude', 'gemini'] });
    if (ahead) await a.run({ type: 'sendQueued', id: a.queue[0].id });
    release();
    await until(() => !a.orch.running && !a.queue.length, 'done');
    assert.deepEqual([t.worked(), notices(a)], [['claude', 'claude'], [why('Codex')]], ahead ? 'sent ahead' : 'in turn');
    assert.ok(!t.runs[1].prompt.includes(prompts().parallelNote(['Claude', 'Codex']).trim()), 'read by one alone');

    const hold = t.hold('gemini');
    void send(a, '@gemini sort the test data');
    await until(() => t.worked().length === 3, 'at work again');
    a.usePrefs(owned);
    await sendTo(a, 'Y', ['claude', 'codex']);
    a.usePrefs({ ...owned, agents: ['gemini'] });
    if (ahead) await a.run({ type: 'sendQueued', id: a.queue[0].id });
    hold();
    await until(() => !a.orch.running && !a.queue.length, 'done');
    assert.deepEqual([t.worked().length, notices(a).at(-1)], [3, why('Claude, Codex')], 'not the owner either');
  }
});

test('recipient: who a message went to is settled as it is sent, whoever leaves or joins before it is read (P01S25C04)', async () => {
  const both = prompts().parallelNote(['Claude', 'Codex']).trim();
  const without: Prefs = { ...PREFS, agents: ['claude', 'gemini'] };
  const why = i18n().notices.notMember('Codex');
  const busy = async (text: string, holding: AgentId[]) => {
    const t = team();
    const a = t.chat();
    const release = Object.fromEntries(holding.map((id) => [id, t.hold(id)]));
    void send(a, text);
    await until(() => t.worked().length === holding.length, 'at work');
    return { t, a, release };
  };
  const last = (t: ReturnType<typeof team>) => t.runs.filter((r) => r.agent === 'claude').at(-1)!.prompt.includes(both);

  // Codex has answered it already, then leaves.
  let { t, a, release } = await busy('@claude sort the test data', ['claude']);
  await sendTo(a, 'X', ['claude', 'codex'], true);
  a.usePrefs(without);
  release.claude();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual([t.worked(), last(t), notices(a)], [['claude', 'codex', 'claude'], true, []]);

  // Away as it goes out, and back before Claude reads it: Codex still missed it.
  ({ t, a, release } = await busy('@claude sort the test data', ['claude']));
  await sendTo(a, 'X', ['claude', 'codex']);
  a.usePrefs(without);
  await a.run({ type: 'sendQueued', id: a.queue[0].id });
  a.usePrefs(PREFS);
  release.claude();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual([t.worked(), last(t), notices(a)], [['claude', 'claude'], false, [why]]);

  // Both busy, and Codex is out of the chat by the time it would read its copy.
  ({ t, a, release } = await busy('@claude @codex sort the test data', ['claude', 'codex']));
  await sendTo(a, 'X', ['claude', 'codex'], true);
  a.usePrefs(without);
  release.codex();
  await until(() => notices(a).length > 0, 'Codex can\'t read it');
  release.claude();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual([t.worked(), last(t), notices(a)], [['claude', 'codex', 'claude'], false, [why]]);
});

test('recipient: a guide still waiting in the adapter is worded as it is written (P01S25C04)', async () => {
  const t = team({ steer: { gemini: 'waiting' } });
  const a = t.chat();
  const release = t.hold('gemini');
  t.hold('codex');
  void send(a, '@codex @gemini sort the test data');
  await until(() => t.worked().length === 2, 'both at work');
  await sendTo(a, 'X', ['codex', 'gemini'], true);
  const run = t.runs.find((r) => r.agent === 'gemini')!;
  await until(() => !!run.letThrough, 'waiting');
  await stopOne(a, 'codex');
  run.letThrough!();
  assert.deepEqual(run.steered, [`${prompts().steerNote.trim()}\n[CEO] : X`], 'Codex was stopped before reading it');
  release();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual(notices(a), [i18n().notices.guideMissed('Codex')]);
});

test('recipient: members named stay the ones a queued message goes to, renamed, switched off or joined since', async () => {
  const exhausted = { updatedAt: 0, exhausted: { until: Date.now() / 1000 + 3600, message: '' } };
  const t = team({ limits: { gemini: exhausted } });
  const members: Prefs = { ...PREFS, roles: { owner: 'claude', moderator: 'claude' }, agents: ['claude', 'codex'] };
  try {
    setLooks({ codex: { name: 'Shiori' } });
    for (const ahead of [false, true]) {
      const a = t.chat(members);
      const from = t.runs.length;
      const release = t.hold('claude');
      void send(a, 'sort the test data');
      await until(() => t.worked(from).length === 1, 'the owner at work');
      await send(a, '@Shiori X');
      await send(a, '@Shiori @gemini Y');
      assert.deepEqual(a.queue.map((q) => q.recipients), [['codex'], ['codex']]);
      setLooks({ codex: { name: 'Luna' } });
      a.usePrefs({ ...members, agents: ['claude', 'codex', 'gemini'] });
      if (ahead) for (const { id } of [...a.queue]) await a.run({ type: 'sendQueued', id });
      release();
      await until(() => !a.orch.running && !a.queue.length, 'done');
      assert.deepEqual(t.worked(from), ['claude', 'codex', 'codex'], ahead ? 'sent ahead' : 'in turn');
      setLooks({ codex: { name: 'Shiori' } });
    }

    const a = t.chat(members);
    const from = t.runs.length;
    const release = t.hold('claude');
    void send(a, '@claude sort the test data');
    await until(() => t.worked(from).length === 1, 'at work');
    await send(a, '@all a name for it?');
    await send(a, '@codex X');
    assert.equal(a.queue[0].recipients, 'all');
    const gate = t.hold('codex');
    release();
    await until(() => t.worked(from).length === 3, 'everyone asked');
    t.off.add('codex');
    gate();
    await until(() => !a.orch.running && !a.queue.length, 'done');
    assert.ok(t.worked(from).slice(3).every((id) => id === 'claude'), 'only the summary');
    assert.equal(notices(a).at(-1), i18n().notices.unavailable('Shiori'));
    assert.equal(t.worked(from).length, 4, 'X is handed to nobody else');
    t.off.clear();

    const b = t.chat({ ...PREFS });
    const start = t.runs.length;
    await send(b, '@all a name for it?');
    assert.ok(!t.worked(start).includes('gemini'), 'out of quota: sits out, as shown');

    const u = team();
    for (const ahead of [false, true]) {
      const c = u.chat(members);
      const begin = u.runs.length;
      const go = u.hold('claude');
      void send(c, '@claude sort the test data');
      await until(() => u.worked(begin).length === 1, 'at work');
      await send(c, '@all a name for it?');
      c.usePrefs({ ...members, agents: ['claude', 'codex', 'gemini'] });
      if (ahead) await c.run({ type: 'sendQueued', id: c.queue[0].id });
      go();
      await until(() => !c.orch.running && !c.queue.length, 'done');
      assert.deepEqual([...new Set(u.worked(begin))], ['claude', 'codex'], 'everyone in the chat when it was sent');
    }
    const d = u.chat(members);
    await send(d, '@codex @gemini look');
    assert.deepEqual(notices(d), [i18n().notices.notMember('Gemini')]);
  } finally {
    setLooks({});
  }
});

test('recipient: in team and brainstorm mode the input tells what the host then does', async (ctx) => {
  ctx.after(() => registerMembers([]));
  const spent: AgentLimits = { updatedAt: 0, exhausted: { until: Date.now() / 1000 + 3600, message: '' } };
  const trio: AgentId[] = ['claude', 'codex', 'gemini'];
  /** What is shown, and whom the host starts first; `off`: not on this computer. */
  type On = { off?: AgentId[]; limits?: Partial<Record<AgentId, AgentLimits>>; barred?: AgentView['barred']; among?: AgentId[] };
  const compare = async (text: string, o: Partial<Prefs> & Pick<Prefs, 'mode'>, on: On = {}) => {
    const prefs: Prefs = { ...PREFS, ...o };
    const ids: AgentId[] = [...trio, 'maid'];
    const agents = ids.filter((id) => !on.off?.includes(id)).map((id): AgentView => ({
      id, label: id, installed: true, enabled: true, busy: false, models: [], limits: on.limits?.[id],
      ...(prefs.agents && !prefs.agents.includes(id) && { excluded: true }),
      ...(on.among?.includes(id) && { barred: on.barred }),
    }));
    const r = draftRecipients(text, prefs, agents);
    const s = r?.starts;
    const shown = !r ? 'nobody' : s ? `${s.role}${s.agent && pickBlocked(agents, s.agent, s.among, roleAccess(s.role, prefs.autonomy, 'readonly', agents.filter(usable).length)) ? '!' : ''}${r.groups.map((g) => ` ${g.agents}`)}` : r.alone ? `alone ${r.groups[0].agents}` : `${r.groups.map((g) => g.agents)}`;
    const t = team({ limits: on.limits, barred: Object.fromEntries((on.among ?? []).map((id) => [id, on.barred])) });
    for (const id of on.off ?? []) t.off.add(id);
    const chat = t.chat(prefs);
    await send(chat, text);
    return [shown, [...new Set(t.worked())].sort().join(' '), chat.orch.conversation.messages.some((m) => m.kind === 'synthesis')];
  };
  registerMembers([{ id: 'maid', label: 'Maid', autoPick: false }]);
  const maidOnly = { off: trio };
  assert.deepEqual(await compare('a typo', { mode: 'team', agents: ['maid'] }), ['alone maid', 'maid', false], 'picked for this chat');
  assert.deepEqual(await compare('a typo', { mode: 'team' }, maidOnly), ['nobody', '', false], 'left alone, she waits to be named');
  assert.deepEqual(await compare('a typo', { mode: 'brainstorm' }, maidOnly), ['nobody', '', false]);
  assert.deepEqual(await compare('a typo', { mode: 'team', roles: { lead: 'maid' } }, maidOnly), ['nobody', '', false], 'no team to lead');
  assert.deepEqual(await compare('a typo', { mode: 'team', roles: { lead: 'codex' } }, maidOnly), ['lead!', '', false]);
  assert.deepEqual(await compare('@maid a typo', { mode: 'team' }, maidOnly), ['alone maid', 'maid', false]);
  assert.deepEqual(await compare('a typo', { mode: 'team', agents: ['codex'] }), ['alone codex', 'codex', false]);
  assert.deepEqual(await compare('a typo', { mode: 'team', agents: ['codex'], roles: { lead: 'gemini' } }), ['lead!', '', false]);
  const tired = { limits: { codex: spent } };
  assert.deepEqual(await compare('a typo', { mode: 'team', agents: ['codex'], roles: { lead: 'codex' } }, tired), ['lead!', '', false], 'the only one leads, out of quota');
  assert.deepEqual(await compare('@codex a typo', { mode: 'team', agents: ['codex'], roles: { lead: 'codex' } }, tired), ['alone codex', 'codex', false], 'named, no lead is asked');
  const others = { limits: { claude: spent, gemini: spent }, off: ['maid'] as AgentId[] };
  assert.deepEqual(await compare('@all a name for it?', { mode: 'team' }, others), ['moderator codex', 'codex', false], 'a discussion, even of one');
  const pair = { mode: 'brainstorm' as const, agents: ['claude', 'codex'] as AgentId[], roles: { moderator: 'codex' as const } };
  assert.deepEqual(await compare('@claude @gemini a name for it?', pair), ['moderator!', 'claude codex', false], 'addressed to others, though one is gone');
  assert.deepEqual(await compare('@claude a name for it?', pair), ['moderator', 'claude codex', true]);
  assert.deepEqual(await compare('@all a name for it?', pair), ['moderator claude,codex', 'claude codex', true]);

  // A member whose CLI can't be held to an access gets none of that work, and the input doesn't say otherwise (P01S32C02).
  const fullOnly = (...among: AgentId[]): On => ({ among, barred: { readonly: 'it never asks', auto: 'it never asks' } });
  const edits = { mode: 'auto' as const, autonomy: 'auto' as const };
  assert.deepEqual(await compare('@gemini a typo', edits, fullOnly('gemini')), ['nobody', '', false]);
  assert.deepEqual(await compare('@gemini a typo', { mode: 'auto' }, fullOnly('gemini')), ['gemini', 'gemini', false], 'with full access it can');
  assert.deepEqual(await compare('@claude @gemini a typo', edits, fullOnly('gemini')), ['claude', 'claude', false]);
  assert.deepEqual(await compare('a typo', { ...edits, agents: ['gemini'] }, fullOnly('gemini')), ['nobody', '', false]);
  assert.deepEqual(await compare('@gemini a name for it?', { mode: 'brainstorm' }, fullOnly('gemini')), ['moderator', 'claude codex', true], 'the others discuss');
  assert.deepEqual(await compare('@all a name for it?', { mode: 'team', agents: trio }, fullOnly('gemini')), ['moderator claude,codex', 'claude codex', true]);
  assert.deepEqual(await compare('a name for it?', { mode: 'brainstorm', roles: { moderator: 'gemini' } }, fullOnly('gemini')), ['moderator!', 'claude codex', false]);
  // The only one who can read is out of quota: asked all the same, as nobody else can. For a plan, the other one is.
  const few = { agents: ['claude', 'gemini'] as AgentId[] };
  const low = { ...fullOnly('gemini'), limits: { claude: spent } };
  assert.deepEqual(await compare('@all a name for it?', { mode: 'auto', ...few }, low), ['claude', 'claude', false]);
  assert.deepEqual(await compare('@all a name for it?', { mode: 'team', ...few }, low), ['moderator claude', 'claude', false]);
  assert.deepEqual(await compare('a typo', { mode: 'team', ...few }, low), ['nobody', '', false]);
  const all = fullOnly('claude', 'codex', 'gemini', 'maid');
  assert.deepEqual(await compare('a name for it?', { mode: 'brainstorm' }, all), ['nobody', '', false]);
  assert.deepEqual(await compare('a typo', { mode: 'team' }, all), ['nobody', '', false], 'nobody can plan');
  assert.deepEqual(await compare('@codex a typo', { mode: 'team' }, all), ['alone codex', 'codex', false], 'one alone needs no plan');
  assert.deepEqual(await compare('a typo', { mode: 'team', roles: { lead: 'gemini' } }, fullOnly('gemini')), ['lead!', '', false]);
  const reads: On = { among: trio, barred: { auto: 'refused', full: 'refused' } };
  assert.deepEqual(await compare('a typo', { mode: 'team', agents: trio }, reads), ['nobody', '', false], 'nobody could carry the plan out');
});

test('recipient: the input shows whom the draft goes to', () => {
  const view = (id: AgentId, o: Partial<AgentView> = {}): AgentView => ({ id, label: id, installed: true, enabled: true, busy: false, models: [], ...o });
  const agents = [view('claude', { busy: true }), view('codex'), view('gemini')];
  const without = [agents[0], agents[1], view('gemini', { excluded: true })];
  const owned: Prefs = { ...PREFS, roles: { owner: 'claude' } };
  const show = (text: string, prefs = owned, follow?: AgentId | AgentId[], guiding = false, members = agents) => {
    const r = draftRecipients(text, prefs, members, follow ? [follow].flat() : [], guiding);
    return r && [r.groups.map((g) => [g.how, ...g.agents].join(' ')).join(', '), r.follow?.join(' '), r.alone].filter((x) => x !== undefined);
  };
  assert.deepEqual(show(''), ['to claude']);
  assert.deepEqual(show('', PREFS), [''], 'the router chooses');
  assert.deepEqual(show('go on', owned, 'codex'), ['to codex', 'codex']);
  assert.deepEqual(show('go on', PREFS, 'codex'), ['to codex', 'codex']);
  assert.deepEqual(show('', owned, 'claude'), ['to claude'], 'the owner is nothing to change back from');
  assert.deepEqual(show('', owned, 'gemini', false, without), ['to claude'], 'gone from the chat');
  assert.deepEqual(show('@gemini look', owned, 'codex'), ['to gemini']);
  assert.deepEqual(show('see `@gemini`', owned, 'codex'), ['to codex', 'codex'], 'quoted, not called');
  assert.deepEqual(show('@all look', owned, 'codex'), ['to claude codex gemini']);
  assert.equal(show('@gemini look', owned, 'codex', false, without), undefined, 'nobody here gets it');
  assert.deepEqual(show('@codex @gemini look', owned, undefined, false, without), ['to codex']);
  assert.deepEqual(show('@claude @codex look', owned, undefined, true), ['guide claude, aside codex']);
  assert.deepEqual(show('', PREFS, undefined, true), ['']);
  const spent = { updatedAt: 0, exhausted: { until: Date.now() / 1000 + 3600, message: '' } };
  const tired = [agents[0], agents[1], view('gemini', { limits: spent })];
  assert.deepEqual(show('@all look', owned, undefined, false, tired), ['to claude codex'], 'out of quota sits out');
  assert.deepEqual(show('@all look', owned, undefined, true, tired), ['guide claude, aside codex gemini'], 'sent ahead, each gets it');
  assert.deepEqual(show('@all look', owned, undefined, false, [tired[2]]), ['to gemini'], 'nobody else is left');
  const command = draftRecipients('@codex /skill ask @gemini', owned, agents, ['gemini'], true, 'codex');
  assert.deepEqual(command, { groups: [{ how: 'to', agents: ['codex'] }] }, 'run by its member at once, not aside');
  const teamMode: Prefs = { ...owned, mode: 'team' };
  assert.deepEqual(show('@codex a typo', teamMode), ['to codex', true]);
  // Several start: who leads or sums up, and only the named ones when there are several (P01S25C02 told this in auto mode only).
  const starts = (text: string, prefs: Prefs, guiding = false, members = agents) => {
    const r = draftRecipients(text, prefs, members, ['codex'], guiding);
    return r?.starts && [r.starts.role, r.starts.agent, ...r.groups.flatMap((g) => g.agents)];
  };
  const picked: Prefs = { ...teamMode, roles: { ...owned.roles, lead: 'gemini', moderator: 'codex' } };
  assert.deepEqual(starts('a typo', teamMode), ['lead', undefined]);
  assert.deepEqual(starts('a typo', picked), ['lead', 'gemini']);
  assert.deepEqual(starts('@codex @gemini a typo', picked), ['lead', 'gemini', 'codex', 'gemini']);
  assert.deepEqual(starts('@all a typo', picked), ['moderator', 'codex', 'claude', 'codex', 'gemini'], 'a discussion, not team work');
  for (const text of ['an idea', '@codex an idea']) assert.deepEqual(starts(text, { ...picked, mode: 'brainstorm' }), ['moderator', 'codex'], text);
  assert.equal(starts('a typo', owned), undefined, 'the router may still start a team');
  // Sent ahead there is no plan: the router picks one, never the owner or the member talked to last.
  assert.deepEqual(show('a typo', teamMode, 'codex', true), ['']);
  assert.deepEqual(show('@claude @codex a typo', teamMode, undefined, true), ['guide claude, aside codex']);
  assert.equal(show('@gemini a typo', teamMode, undefined, false, without), undefined, 'nobody here gets it');
  assert.deepEqual(show('@claude a typo', teamMode, undefined, true), ['guide claude'], 'sent ahead to one: not "only to"');
  assert.deepEqual(show('@codex a typo', teamMode, undefined, true), ['aside codex']);
  assert.deepEqual(draftRecipients('@codex /skill', teamMode, agents, undefined, false, 'codex'), { groups: [{ how: 'to', agents: ['codex'] }] });
  // Sent ahead: read with the work it goes into, or answered aside, which is read-only (P01S32C02).
  const noReading = { barred: { readonly: 'it never asks', auto: 'it never asks' } };
  const held = [view('claude', { busy: true, ...noReading }), view('codex', noReading), agents[2]];
  assert.deepEqual(show('@claude @codex @gemini look', owned, undefined, true, held), ['guide claude, aside gemini']);
  assert.equal(show('@codex look', owned, undefined, true, held), undefined);
  assert.deepEqual(show('go on', { ...PREFS, autonomy: 'auto' }, 'codex', false, held), [''], 'the member talked to last can\'t: the router chooses');

  // Several named last (P01S25C04).
  assert.deepEqual(show('go on', owned, ['claude', 'codex']), ['to claude codex', 'claude codex'], 'more than the owner');
  assert.deepEqual(show('go on', owned, ['claude', 'codex'], true), ['guide claude, aside codex', 'claude codex']);
  assert.deepEqual(show('@codex go on', owned, ['claude', 'codex']), ['to codex']);
  assert.deepEqual(show('go on', owned, ['codex', 'gemini'], false, without), ['to codex', 'codex'], 'one has left');
  // Someone who can't read only: sent the other way (Alt+Enter), a message may go to others than shown.
  const full = [agents[0], agents[1], view('gemini', noReading)];
  assert.deepEqual(show('go on', owned, 'gemini', false, full), ['to gemini', 'gemini'], 'queued');
  assert.deepEqual(show('go on', owned, 'gemini', true, full), ['guide claude'], 'can\'t answer aside');
  assert.deepEqual(show('go on', owned, ['codex', 'gemini'], false, full), ['to codex gemini', 'codex gemini']);
  assert.deepEqual(show('go on', owned, ['codex', 'gemini'], true, full), ['aside codex', 'codex']);
  // Whether there is someone to drop doesn't depend on who can take this one.
  const toDrop = (text: string, follow: AgentId[], guiding = false) => !!draftRecipients(text, owned, full, follow, guiding)?.held;
  assert.deepEqual([toDrop('', ['gemini'], true), toDrop('', ['claude', 'gemini'], true), toDrop('', ['claude', 'gemini'])], [true, true, true]);
  assert.deepEqual([toDrop('', []), toDrop('', ['claude']), toDrop('@codex look', ['claude', 'gemini'])], [false, false, false]);

  assert.deepEqual(nextFollow('@codex look', agents), ['codex']);
  assert.deepEqual(nextFollow('go on', agents, ['codex']), ['codex']);
  assert.deepEqual(nextFollow('@gemini look', without, ['codex']), ['codex'], 'refused: nothing was asked');
  assert.deepEqual(nextFollow('@claude @gemini look', agents, ['codex']), ['claude', 'gemini']);
  assert.deepEqual(nextFollow('@claude @gemini look', without, ['codex']), ['claude'], 'who it went to');
  assert.deepEqual(nextFollow('@claude go on', agents, ['claude', 'codex']), ['claude'], 'one alone narrows it down');
  assert.deepEqual(nextFollow('@all look', agents, ['claude', 'codex']), []);
  const two: AgentId[] = ['codex', 'gemini'];
  assert.equal(inChat(two, agents), two, 'the same list: nothing to update');
  assert.deepEqual([inChat(two, without), inChat(['gemini'], without)], [['codex'], []]);
});
