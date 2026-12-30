// Messages sent ahead target busy members independently of the ordinary queue.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prompts } from '../core/prompts';
import { appendDraft, draftOf } from '../core/restore';
import { PREDICT_TRIGGER, WORK_NAME_EXAMPLE } from '../core/suggestion';
import { messageText, type AgentId, type Conversation, type Followup } from '../core/types';
import { messageRows, pendingRows, runPieces } from '../webview/util';
import type { ChatSession } from '../host/session';
import { until } from './session-host';
import { PREFS, send, team, texts, tick } from './stand-in-team';

process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'harness-followup-'));

/** The CEO's message as the agent got it, without the chat transcript before it. */
const task = (prompt: string) => prompt.split('---').at(-1)!;
const users = (s: ChatSession) => s.orch.conversation.messages.filter((m) => m.role === 'user').map(messageText);
/** What waits for a member (or waits for the router), without the texts already taken back. */
const hanging = (s: ChatSession) => (s.orch.conversation.followups ?? []).filter((f) => !f.back).map((f) => [f.text, f.agent]);
const workOf = (s: ChatSession, agent: AgentId) => s.orch.conversation.messages.find((m) => m.agent === agent && m.status === 'streaming')!;

test('followup: a busy member reads it right after its turn, before the queue and without waiting for the others', async () => {
  const t = team({ replies: { gemini: (p) => (/conclusion table/.test(task(p)) ? 'table added' : 'gemini: done') } });
  const a = t.chat();
  const releaseGemini = t.hold('gemini');
  const releaseCodex = t.hold('codex');
  void send(a, '@gemini @codex go through the notes');
  await until(() => t.worked().length === 2, 'both at work');
  const work = workOf(a, 'gemini');
  await send(a, '@claude X');

  await send(a, '@gemini add the conclusion table', true);
  assert.deepEqual(hanging(a), [['@gemini add the conclusion table', 'gemini']]);
  assert.equal(a.orch.conversation.followups![0].work, work.id, 'under Gemini\'s work');
  assert.deepEqual(texts(a), ['@claude X'], 'the queue only has X');
  await tick();
  assert.equal(t.worked().length, 2, 'no CLI started for it');
  assert.ok(!users(a).includes('@gemini add the conclusion table'), 'in the chat once read');

  releaseGemini();
  await until(() => t.worked().filter((x) => x === 'gemini').length === 2, 'Gemini reads it');
  const read = t.runs.filter((r) => r.agent === 'gemini')[1];
  assert.match(task(read.prompt), /add the conclusion table/);
  assert.ok(read.sessionId && read.sessionId === a.orch.conversation.sessions.gemini?.id, 'its own session, resumed');
  assert.equal(read.autonomy, 'full', 'with the permissions of its turn');
  assert.equal(workOf(a, 'codex').status, 'streaming', 'Codex still at work: Gemini did not wait for it');
  await until(() => a.orch.conversation.messages.at(-1)?.status === 'done', 'Gemini answered');
  const reply = a.orch.conversation.messages.at(-1)!;
  const asked = a.orch.conversation.messages.at(-2)!;
  assert.deepEqual([asked.role, messageText(asked)], ['user', '@gemini add the conclusion table']);
  assert.deepEqual([reply.agent, reply.replyTo, messageText(reply)], ['gemini', asked.id, 'table added'], 'the answer under it');
  assert.ok(!t.worked().includes('claude'), 'X waits while Codex works');

  releaseCodex();
  await until(() => !a.orch.running && !a.queue.length, 'X ran');
  assert.deepEqual(t.worked().slice(-1), ['claude']);
  assert.equal(t.worked().filter((x) => x === 'gemini').length, 2, 'read once');
  assert.deepEqual(t.overlaps, []);
});

test('followup: several for one member are read in one run, in the order sent', async () => {
  const t = team();
  const a = t.chat();
  const release = t.hold('gemini');
  void send(a, '@gemini check the timeline');
  await until(() => t.worked().includes('gemini'), 'Gemini at work');
  await send(a, '@gemini add the conclusion table', true);
  await send(a, '@gemini also check the links', true);
  assert.deepEqual(hanging(a), [
    ['@gemini add the conclusion table', 'gemini'],
    ['@gemini also check the links', 'gemini'],
  ]);
  release();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual(t.worked(), ['gemini', 'gemini'], 'started once for both');
  const read = task(t.runs.filter((r) => r.agent === 'gemini')[1].prompt);
  const [i, j] = [read.indexOf('add the conclusion table'), read.indexOf('also check the links')];
  assert.ok(i >= 0 && j > i, 'both, in the order sent');
  assert.deepEqual(users(a).slice(1), ['@gemini add the conclusion table', '@gemini also check the links']);
  const reply = a.orch.conversation.messages.at(-1)!;
  assert.equal(reply.replyTo, a.orch.conversation.messages.at(-2)!.id);
});

test('followup: in a team round the lead\'s check waits for it and sees the answer; nobody runs twice at once', async () => {
  const leadPlans = (p: string) => p.includes('team-plan') && !p.includes('team-status');
  const tasks = ['write the parser', 'write the docs'].map((task, i) => ({ id: `t${i + 1}`, title: task, agent: 'codex', domain: 'code', tier: 'standard', dependsOn: [], task }));
  const plan = `Plan.\n\n\`\`\`team-plan\n${JSON.stringify({ tasks })}\n\`\`\``;
  const t = team({
    steer: { codex: 'missed' },
    replies: {
      claude: (p) => (leadPlans(p) ? plan : p.includes('team-status') ? 'Checked.\n\n```team-status\n{"status": "done", "reason": "ok"}\n```' : 'claude: done'),
      codex: (p) => (/error paths/.test(task(p)) ? 'error paths covered' : 'parser written'),
    },
  });
  const a = t.chat({ ...PREFS, mode: 'team', agents: ['claude', 'codex'] });
  const releaseTask = t.hold('codex');
  void send(a, 'build the parser');
  await until(() => t.worked().includes('codex'), 'Codex on its first task');
  const taskMsg = workOf(a, 'codex');
  assert.equal(taskMsg.kind, 'task');
  await send(a, '@codex also cover the error paths', true);
  assert.equal(a.orch.conversation.followups?.[0].work, taskMsg.id, 'under the task');
  assert.equal(t.runs.find((r) => r.agent === 'codex')?.steered.length, 1, 'the active turn was tried first');

  const releaseRead = t.hold('codex');
  releaseTask();
  await until(() => t.worked().filter((x) => x === 'codex').length === 2, 'Codex reads it');
  await tick();
  assert.deepEqual(t.worked(), ['claude', 'codex', 'codex'], 'its next task and the check wait for the read');
  releaseRead();
  await until(() => !a.orch.running, 'the round ended');
  assert.deepEqual(t.worked(), ['claude', 'codex', 'codex', 'codex', 'claude'], 'plan, task, the follow-up, the next task, then the check');
  const check = t.runs.filter((r) => r.agent === 'claude')[1];
  assert.match(check.prompt, /team-status/);
  assert.match(check.prompt, /error paths covered/, 'the check sees the answer');
  assert.deepEqual(t.overlaps, [], 'Codex never ran twice at once');
});

test('followup: sent ahead to everyone, the idle member answers aside and each busy one gets a copy (D7 a)', async () => {
  const t = team();
  const a = t.chat();
  const releaseClaude = t.hold('claude');
  const releaseGemini = t.hold('gemini');
  void send(a, '@claude @gemini sort the test data');
  await until(() => t.worked().length === 2, 'both at work');
  const [claudeWork, geminiWork] = [workOf(a, 'claude'), workOf(a, 'gemini')];

  await send(a, '@all confirm the test folder path', true);
  const asked = a.orch.conversation.messages.filter((m) => m.role === 'user' && messageText(m) === '@all confirm the test folder path');
  assert.equal(asked.length, 1, 'one message in the chat');
  const side = a.orch.conversation.messages.find((m) => m.side)!;
  assert.deepEqual([side.agent, side.replyTo, side.status], ['codex', asked[0].id, 'done'], 'Codex, idle, answered under it');
  assert.equal(t.runs.find((r) => r.agent === 'codex')!.autonomy, 'readonly');
  assert.deepEqual(
    a.orch.conversation.followups?.map((f) => [f.agent, f.work, f.posted]),
    [
      ['claude', claudeWork.id, asked[0].id],
      ['gemini', geminiWork.id, asked[0].id],
    ],
    'a copy under each busy member\'s work',
  );
  assert.deepEqual(texts(a), [], 'not in the queue');

  releaseGemini();
  await until(() => t.worked().filter((x) => x === 'gemini').length === 2, 'Gemini reads its copy');
  releaseClaude();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual(t.worked(), ['claude', 'gemini', 'codex', 'gemini', 'claude'], 'each read once after its own turn');
  const replies = a.orch.conversation.messages.filter((m) => m.role === 'agent' && m.replyTo === asked[0].id).map((m) => m.agent);
  assert.deepEqual(replies, ['codex', 'gemini', 'claude'], 'all replying to the same message');
  assert.equal(users(a).filter((u) => u === '@all confirm the test folder path').length, 1, 'never shown twice');
});

test('followup: taken back before it is read, it never runs and its text goes back to the input (D7 b)', async () => {
  const t = team();
  const a = t.chat();
  const release = t.hold('gemini');
  void send(a, '@gemini check the timeline');
  await until(() => t.worked().includes('gemini'), 'Gemini at work');
  await send(a, '@codex X');
  await send(a, 'add the conclusion table @gemini', true);
  await send(a, 'also check the links @gemini', true);
  const [first, second] = a.orch.conversation.followups!;
  await a.run({ type: 'retract', id: first.id });
  await a.run({ type: 'retract', id: second.id });
  await a.run({ type: 'retract', id: second.id }); // a second click on a card already gone
  assert.deepEqual(hanging(a), [], 'gone from under the work');
  assert.deepEqual(a.orch.returned.map((r) => r.text), ['add the conclusion table @gemini', 'also check the links @gemini'], 'in the order taken back, once each');
  assert.deepEqual(texts(a), ['@codex X'], 'the queue is untouched');
  assert.equal(workOf(a, 'gemini').status, 'streaming', 'the work goes on');

  release();
  await until(() => !a.orch.running && !a.queue.length, 'done');
  assert.deepEqual(t.worked(), ['gemini', 'codex'], 'Gemini did not start again for them');
  assert.ok(!users(a).some((u) => /conclusion table|check the links/.test(u)));
});

test('followup: the input gets taken-back text after its draft, a paragraph each, never replacing it', () => {
  assert.equal(appendDraft('', 'add the conclusion table'), 'add the conclusion table');
  assert.equal(
    appendDraft(appendDraft('my draft', 'add the conclusion table'), 'check the links'),
    'my draft\n\nadd the conclusion table\n\ncheck the links',
  );
  assert.equal(appendDraft('my draft\n', 'x'), 'my draft\n\nx', 'one blank line, not two');
});

test('followup: Stop sends what was not read back to the input; nothing starts for it', async () => {
  const t = team();
  const a = t.chat();
  t.hold('gemini');
  void send(a, '@gemini check the timeline');
  await until(() => t.worked().includes('gemini'), 'Gemini at work');
  await send(a, '@gemini add the conclusion table', true);
  await a.run({ type: 'stop' });
  await until(() => !a.orch.running, 'stopped');
  await tick();
  assert.deepEqual(t.worked(), ['gemini']);
  assert.deepEqual(a.orch.returned.map((r) => r.text), ['@gemini add the conclusion table']);
  assert.deepEqual(hanging(a), []);
  assert.ok(!users(a).includes('@gemini add the conclusion table'));
});

test('followup: Stop while it is read: nobody the answer before it called takes the turn', async () => {
  const t = team({ replies: { claude: (p) => (/implement/.test(task(p)) ? 'Done. @codex please review.' : 'claude: noted') } });
  const a = t.chat();
  const releaseWork = t.hold('claude');
  void send(a, '@claude implement the parser');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@claude keep it small', true);
  const releaseRead = t.hold('claude');
  releaseWork();
  await until(() => t.worked().filter((x) => x === 'claude').length === 2, 'Claude reads it');
  await a.run({ type: 'stop' });
  await until(() => !a.orch.running, 'stopped');
  await tick();
  assert.deepEqual(t.worked(), ['claude', 'claude'], 'Codex never started');
  releaseRead();
});

test('followup: across reloads it is kept with the chat, and goes back to the input instead of running', async () => {
  const t = team();
  let saved: Conversation | undefined;
  const store = { save: async (conv: Conversation) => void (saved = JSON.parse(JSON.stringify(conv))), setLast: async () => {}, blocked: () => undefined, opened: async () => {} };
  const a = t.chat(PREFS, store);
  t.hold('gemini');
  void send(a, '@gemini check the timeline');
  await until(() => t.worked().includes('gemini'), 'Gemini at work');
  await send(a, '@gemini add the conclusion table', true);
  await tick();
  assert.deepEqual(saved?.followups?.map((f) => f.text), ['@gemini add the conclusion table'], 'saved as soon as sent');

  await a.shutdown(); // the window goes away
  assert.deepEqual(saved?.followups?.map((f) => [f.text, f.back]), [['@gemini add the conclusion table', undefined]], 'still hanging in the chat');
  assert.equal(a.orch.returned.length, 0, 'not handed to a view that is gone');

  const b = t.chat(PREFS, store);
  await b.load(saved!);
  await tick();
  assert.deepEqual(b.orch.returned.map((r) => r.text), ['@gemini add the conclusion table'], 'for the input');
  assert.deepEqual(hanging(b), [], 'not under any work');
  assert.deepEqual(saved?.followups?.map((f) => [f.text, f.back]), [['@gemini add the conclusion table', true]], 'kept until the input has it');

  // Reloaded again before the view took it: still there, once.
  const c = t.chat(PREFS, store);
  await c.load(saved!);
  await tick();
  assert.deepEqual(c.orch.returned.map((r) => r.text), ['@gemini add the conclusion table']);
  c.received(c.orch.returned.map((r) => r.id));
  await tick();
  assert.equal(saved?.followups, undefined, 'gone once the input has it');
  assert.deepEqual(t.worked(), ['gemini'], 'nothing started');
});

test('followup: under a side answer it goes on in that answer\'s own session, read-only, and keeps none', async () => {
  const t = team();
  const a = t.chat();
  const releaseClaude = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  const releaseCodex = t.hold('codex');
  void send(a, '@codex quick question', true);
  await until(() => t.worked().includes('codex'), 'Codex answering aside');
  await send(a, '@codex and one more', true);
  const side = a.orch.conversation.messages.find((m) => m.side)!;
  assert.equal(a.orch.conversation.followups?.[0].work, side.id);
  releaseCodex();
  await until(() => t.worked().filter((x) => x === 'codex').length === 2, 'Codex reads it');
  const [asked, read] = t.runs.filter((r) => r.agent === 'codex');
  assert.match(task(read.prompt), /and one more/);
  assert.equal(read.autonomy, 'readonly');
  assert.ok(asked.answeredIn && read.sessionId === asked.answeredIn, 'the side answer\'s session');
  releaseClaude();
  await until(() => !a.orch.running, 'done');
  assert.equal(a.orch.conversation.sessions.codex, undefined, 'no session kept');
  assert.deepEqual(t.overlaps, []);
});


test('followup: sent to the moderator while summarizing, it is read like the summary: no tools, no session, given the summary', async () => {
  const t = team({ replies: { claude: (p) => (/list the risks/.test(p) ? 'risks listed' : 'claude view'), codex: (p) => (/list the risks/.test(p) ? 'risks listed' : 'codex view') } });
  const a = t.chat({ ...PREFS, mode: 'brainstorm', agents: ['claude', 'codex'] });
  const releases = [t.hold('claude', (req) => !!req.ephemeral), t.hold('codex', (req) => !!req.ephemeral)];
  void send(a, 'compare the two parsers');
  const summary = await until(() => a.orch.conversation.messages.find((m) => m.kind === 'synthesis' && m.status === 'streaming'), 'the summary under way');
  const moderator = summary.agent!;
  const before = a.orch.conversation.sessions[moderator]?.id;
  await send(a, `@${moderator} also list the risks`, true);
  assert.equal(a.orch.conversation.followups?.[0].work, summary.id, 'under the summary');
  for (const release of releases) release();
  await until(() => !a.orch.running, 'done');
  const read = t.runs.filter((r) => r.agent === moderator).at(-1)!;
  assert.match(read.prompt, /also list the risks/);
  assert.deepEqual([read.ephemeral, read.sessionId, read.autonomy], [true, undefined, 'readonly'], 'like the summary');
  assert.match(read.prompt, /compare the two parsers/, 'the summary\'s brief');
  assert.ok(read.prompt.includes(`${moderator} view`), 'and the summary itself');
  assert.equal(a.orch.conversation.sessions[moderator]?.id, before, 'the moderator\'s session in this chat is untouched');
  // Only the summary names the chat's work (P01S34 D3). What follows it may still suggest the next message.
  assert.deepEqual(t.runs.filter((r) => r.prompt.includes(WORK_NAME_EXAMPLE)).map((r) => [r.agent, r === read]), [[moderator, false]]);
  assert.ok(read.prompt.includes(PREDICT_TRIGGER));
});

test('followup: a member who ran out of quota can\'t read it: it goes back to the input', async () => {
  const t = team({ errors: { gemini: (p) => (/timeline/.test(task(p)) ? 'You have hit your usage limit reached|1900000000' : undefined) } });
  const a = t.chat();
  const release = t.hold('gemini');
  void send(a, '@gemini check the timeline');
  await until(() => t.worked().includes('gemini'), 'Gemini at work');
  await send(a, '@gemini add the conclusion table', true);
  release();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual(t.worked(), ['gemini'], 'no read');
  assert.deepEqual(a.orch.returned.map((r) => r.text), ['@gemini add the conclusion table']);
});

test('followup: copies for two members who both run out of quota go back once', async () => {
  const quota = (p: string) => (/sort the test data/.test(task(p)) ? 'You have hit your usage limit reached|1900000000' : undefined);
  const t = team({ errors: { claude: quota, gemini: quota } });
  const a = t.chat();
  const releaseClaude = t.hold('claude');
  const releaseGemini = t.hold('gemini');
  void send(a, '@claude @gemini sort the test data');
  await until(() => t.worked().length === 2, 'both at work');
  await send(a, '@claude @gemini add a summary', true);
  assert.equal(hanging(a).length, 2, 'a copy each');
  releaseGemini();
  await until(() => workOf(a, 'gemini') === undefined, 'Gemini out of quota');
  assert.deepEqual(a.orch.returned.map((r) => r.text), ['@claude @gemini add a summary'], 'the whole message goes back');
  assert.deepEqual(hanging(a), [], 'and Claude\'s copy with it');
  a.received(a.orch.returned.map((r) => r.id)); // the input has it
  releaseClaude();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual(a.orch.returned, [], 'not a second time');
  assert.deepEqual(t.worked(), ['claude', 'gemini']);
});

test('followup: the work ends while the router chooses: an idle pick still answers aside, read-only', async () => {
  const t = team({ classifier: 'llm' });
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  const router = t.hold('router');
  const pending = send(a, 'what does this function return?', true);
  await until(() => t.runs.some((r) => r.classifier), 'router asked');
  release();
  await until(() => a.orch.conversation.messages.find((m) => m.agent === 'claude')?.status === 'done', 'Claude done');
  router();
  await pending;
  await until(() => !a.orch.running, 'done');
  const run = t.runs.filter((r) => !r.classifier).at(-1)!;
  assert.deepEqual([run.agent, run.autonomy, run.sessionId], ['codex', 'readonly', undefined], 'aside, though the chat allows full access');
  assert.ok(a.orch.conversation.messages.some((m) => m.side && m.agent === 'codex'));
});

test('followup: a retry of its answer keeps that run\'s permissions and everything sent ahead', async () => {
  const t = team();
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  await send(a, '@codex write the parser');
  const answer = a.orch.conversation.messages.find((m) => m.agent === 'codex')!;
  const release = t.hold('claude');
  void a.run({ type: 'review', id: answer.id });
  await until(() => t.worked().includes('claude'), 'Claude reviewing');
  await send(a, '@claude check the error paths too', true);
  await send(a, '@claude and the tests', true);
  release();
  await until(() => !a.orch.running, 'done');
  assert.equal(t.runs.filter((r) => r.agent === 'claude')[1].autonomy, 'readonly', 'read with the review\'s permissions');
  const reply = a.orch.conversation.messages.filter((m) => m.agent === 'claude').at(-1)!;
  assert.ok(reply.readAhead);

  await a.run({ type: 'rerun', id: reply.id, stronger: true });
  const retry = t.runs.filter((r) => r.agent === 'claude').at(-1)!;
  assert.equal(retry.autonomy, 'readonly', 'still read-only');
  const brief = task(retry.prompt);
  assert.ok(brief.includes('check the error paths too') && brief.includes('and the tests'), 'both messages again');
});

test('followup: read in the order sent, also when the router took longer to place the first', async () => {
  const t = team({ classifier: 'llm' });
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  const router = t.hold('router');
  const first = send(a, 'polish the essay wording', true); // writing: the router picks Claude
  await until(() => t.runs.some((r) => r.classifier), 'router asked');
  await send(a, '@claude and keep the tone', true);
  router();
  await first;
  assert.deepEqual(hanging(a), [
    ['polish the essay wording', 'claude'],
    ['@claude and keep the tone', 'claude'],
  ]);
  release();
  await until(() => !a.orch.running, 'done');
  const full = t.runs.filter((r) => r.agent === 'claude' && !r.classifier)[1].prompt;
  const read = task(full);
  const [i, j] = [read.indexOf('polish the essay wording'), read.indexOf('and keep the tone')];
  assert.ok(i >= 0 && j > i, 'both, in the order sent');
  // What Harness says about them comes before the user's words, which end the message (P01S27 D1).
  const note = prompts().followupNote.trim();
  assert.ok(full.includes(note) && !read.includes(note), full);
});

test('followup: a team task waits while its member answers aside and reads what was sent ahead after that', async () => {
  const leadPlans = (p: string) => p.includes('team-plan') && !p.includes('team-status');
  const tasks = [
    { id: 't1', title: 'write the parser', agent: 'codex', domain: 'code', tier: 'standard', dependsOn: [], task: 'write the parser' },
    { id: 't2', title: 'review the parser', agent: 'gemini', domain: 'code', tier: 'standard', dependsOn: ['t1'], task: 'review the parser' },
  ];
  const plan = `Plan.\n\n\`\`\`team-plan\n${JSON.stringify({ tasks })}\n\`\`\``;
  const t = team({
    replies: { claude: (p) => (leadPlans(p) ? plan : p.includes('team-status') ? 'Checked.\n\n```team-status\n{"status": "done", "reason": "ok"}\n```' : 'claude: done') },
  });
  const a = t.chat({ ...PREFS, mode: 'team' });
  const releaseTask = t.hold('codex');
  void send(a, 'build the parser');
  await until(() => t.worked().includes('codex'), 'Codex on t1');
  const releaseSide = t.hold('gemini');
  void send(a, '@gemini quick question', true);
  await until(() => t.worked().includes('gemini'), 'Gemini answering aside');
  await send(a, '@gemini and one more', true);
  const releaseRead = t.hold('gemini');
  const geminiRuns = () => t.worked().filter((x) => x === 'gemini').length;

  releaseTask();
  await until(() => a.orch.conversation.messages.find((m) => m.kind === 'task' && m.agent === 'codex')?.status === 'done', 't1 done');
  await tick();
  assert.equal(geminiRuns(), 1, 't2 waits for the side answer');
  releaseSide();
  await until(() => geminiRuns() === 2, 'Gemini reads what was sent ahead');
  await tick();
  assert.equal(geminiRuns(), 2, 't2 waits for that too');
  releaseRead();
  await until(() => !a.orch.running, 'done');
  assert.equal(geminiRuns(), 3, 'then t2');
  assert.deepEqual(t.overlaps, [], 'Gemini never ran twice at once');
});

test('followup: its answer hands the turn on like any answer', async () => {
  const t = team({ replies: { claude: (p) => (/ask codex/.test(task(p)) ? 'Sure. @codex please review the parser.' : 'claude: done') } });
  const a = t.chat();
  const release = t.hold('claude');
  void send(a, '@claude implement the parser');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@claude then ask codex to review it', true);
  release();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual(t.worked(), ['claude', 'claude', 'codex'], 'Codex takes the turn');
  assert.match(t.runs.find((r) => r.agent === 'codex')!.prompt, /please review the parser/);
});

test('followup (nai): a message taken back gives the files it carried back to the draft\'s attachments', () => {
  assert.deepEqual(draftOf('fix this\n\n`src/a.ts`\n`shots/b.png`'), { text: 'fix this', attachments: ['src/a.ts', 'shots/b.png'] });
  assert.deepEqual(draftOf('`src/a.ts`'), { text: '', attachments: ['src/a.ts'] }, 'files only');
  assert.deepEqual(draftOf('see `src/a.ts` here'), { text: 'see `src/a.ts` here', attachments: [] }, 'a path in the words stays there');
  assert.deepEqual(draftOf('line one\n\nline two'), { text: 'line one\n\nline two', attachments: [] });
});

// ---------- Read after the current step (P01S04C03) ----------

test('steer: a busy member whose CLI takes it mid-turn reads it after the current step, and never again', async () => {
  let stale = false;
  // Its session gone (another machine): the resumed run fails, and the run started afresh is shown the whole chat.
  const gone = (p: string) => (stale && !/sort the test data/.test(p) ? 'No conversation found with session ID: x' : undefined);
  const t = team({ steer: { claude: 'adopted' }, errors: { claude: gone } });
  const a = t.chat();
  const release = t.hold('claude');
  void send(a, '@claude sort the test data');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@gemini X');
  await send(a, '@claude skip the fixtures folder', true);
  await until(() => !a.orch.conversation.followups, 'taken into the turn');
  const work = t.runs.find((r) => r.agent === 'claude')!;
  assert.deepEqual(work.steered.map(task), [`${prompts().steerNote.trim()}\n[CEO] : @claude skip the fixtures folder`], 'written into its turn, the note first (P01S27 D1)');
  const asked = a.orch.conversation.messages.at(-1)!;
  assert.deepEqual([asked.role, messageText(asked), asked.steered], ['user', '@claude skip the fixtures folder', ['claude']], 'in the chat, marked as taken in');
  assert.deepEqual(texts(a), ['@gemini X'], 'not in the queue');

  release();
  await until(() => !a.orch.running && !a.queue.length, 'X ran');
  assert.deepEqual(t.worked(), ['claude', 'gemini'], 'not read again');
  assert.match(t.runs.find((r) => r.agent === 'gemini')!.prompt, /skip the fixtures folder/, 'the others are shown it as usual');
  await send(a, '@claude next');
  await until(() => !a.orch.running, 'next');
  assert.doesNotMatch(t.runs.filter((r) => r.agent === 'claude').at(-1)!.prompt, /skip the fixtures folder/, 'its session has it already');

  stale = true;
  await send(a, '@claude again');
  await until(() => !a.orch.running, 'again');
  const [resumed, fresh] = t.runs.filter((r) => r.agent === 'claude').slice(-2);
  assert.ok(resumed.sessionId && !fresh.sessionId, 'the session was gone: started afresh');
  assert.match(fresh.prompt, /skip the fixtures folder/, 'a new session is shown it again');
});

test('steer: what the run writes after taking it in shows below the message (P01S04C06)', async () => {
  // Its next words come in the same read as the echo: the cut is made before they are applied.
  const t = team({ steer: { claude: 'adopted' }, partial: { claude: 'Sorting the data.' }, echo: { claude: 'Skipping fixtures. ' } });
  const a = t.chat();
  const release = t.hold('claude');
  void send(a, '@claude sort the test data');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@claude skip the fixtures folder', true);
  await until(() => !a.orch.conversation.followups, 'taken into the turn');
  release();
  await until(() => !a.orch.running, 'done');
  const { messages } = a.orch.conversation;
  const run = messages.find((m) => m.agent === 'claude')!;
  const asked = messages.find((m) => m.steered)!;
  assert.deepEqual(run.splits, [{ at: 1, message: asked.id }], 'cut where it read the message');
  const shown = (pieces: ReturnType<typeof runPieces>) => pieces.map((p) => [p.before, p.parts.map((x) => (x.type === 'text' ? x.text : x.type === 'tool' && x.id))]);
  assert.deepEqual(shown(runPieces(run)), [[[], ['Sorting the data.']], [[asked.id], ['Skipping fixtures. claude: done']]], 'the text after it is a part of its own');
  const cuts = [{ at: 0, message: 'a' }, { at: 1, message: 'b' }, { at: 1, message: 'c' }];
  assert.deepEqual(shown(runPieces({ parts: run.parts, splits: cuts })), [[['a'], ['Sorting the data.']], [['b', 'c'], ['Skipping fixtures. claude: done']]], 'empty stretches pass their messages on');
});

test('steer: written in the order sent, also when the router took longer to place the first', async () => {
  const t = team({ classifier: 'llm', steer: { claude: 'adopted' } });
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  const release = t.hold('claude');
  void send(a, '@claude long work');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  const work = t.runs.find((r) => r.agent === 'claude')!;
  const router = t.hold('router');
  const first = send(a, 'polish the essay wording', true); // writing: the router picks Claude
  await until(() => t.runs.some((r) => r.classifier), 'router asked');
  const second = send(a, '@claude and keep the tone', true);
  await tick();
  assert.equal(work.steered.length, 0, 'the correction waits for the message before it');
  router();
  await Promise.all([first, second]);
  await until(() => work.steered.length === 2, 'both written');
  assert.deepEqual(work.steered.map((s) => s.split('\n')[1]), ['[CEO] : polish the essay wording', '[CEO] : @claude and keep the tone']);
  release();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual(t.worked(), ['claude'], 'neither read again');
});

test('steer: a copy being written stays when another recipient runs out of quota, who is named as sitting it out', async () => {
  const quota = (p: string) => (/sort the test data/.test(task(p)) ? 'You have hit your usage limit reached|1900000000' : undefined);
  const t = team({ errors: { gemini: quota }, steer: { claude: 'missed' } });
  const a = t.chat();
  const releaseClaude = t.hold('claude');
  const releaseGemini = t.hold('gemini');
  void send(a, '@claude @gemini sort the test data');
  await until(() => t.worked().length === 2, 'both at work');
  await send(a, '@claude @gemini add a summary', true);
  releaseGemini();
  await until(() => workOf(a, 'gemini') === undefined, 'Gemini out of quota');
  assert.deepEqual(a.orch.returned, [], 'not back to the input: Claude may be reading it');
  const asked = a.orch.conversation.messages.filter((m) => m.role === 'user' && messageText(m) === '@claude @gemini add a summary');
  assert.equal(asked.length, 1, 'in the chat');
  const named = a.orch.conversation.messages.find((m) => m.role === 'system' && /Gemini/.test(messageText(m)));
  assert.equal(named?.replyTo, asked[0].id, 'Gemini named under it');
  assert.deepEqual(hanging(a), [['@claude @gemini add a summary', 'claude']], 'Claude\'s copy goes on');

  releaseClaude();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual(t.worked(), ['claude', 'gemini', 'claude'], 'missed its turn: Claude reads it once after');
  assert.equal(a.orch.conversation.messages.at(-1)!.replyTo, asked[0].id);
});

test('steer: a colleague taking over a run out of quota is given what that run took in mid-turn', async () => {
  const quota = (p: string) => (/essay/.test(task(p)) ? 'You have hit your usage limit reached|1900000000' : undefined);
  const t = team({ classifier: 'llm', steer: { claude: 'adopted' }, errors: { claude: quota } });
  const a = t.chat({ ...PREFS, agents: ['claude', 'codex'] });
  const release = t.hold('claude');
  void send(a, 'polish the essay wording'); // writing: the router picks Claude
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@claude use British spelling', true);
  await until(() => a.orch.conversation.messages.some((m) => m.steered), 'taken in');
  release();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual(t.worked(), ['claude', 'codex'], 'Codex takes over');
  const brief = task(t.runs.find((r) => r.agent === 'codex')!.prompt);
  const [i, j] = [brief.indexOf('polish the essay wording'), brief.indexOf('use British spelling')];
  assert.ok(i >= 0 && j > i, 'the task, then the correction');
});

test('steer: missed this turn, it is read once right after it, before the queue; no taking it back while written', async () => {
  const t = team({ steer: { claude: 'missed' } });
  const a = t.chat();
  const release = t.hold('claude');
  void send(a, '@claude sort the test data');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@gemini X');
  await send(a, '@claude skip the fixtures folder', true);
  const [f] = a.orch.conversation.followups!;
  assert.deepEqual([f.steering, f.sent], [true, true], 'read after this step');
  await a.run({ type: 'retract', id: f.id });
  assert.deepEqual(hanging(a), [['@claude skip the fixtures folder', 'claude']], 'the CLI may be reading it: it stays');
  assert.deepEqual(a.orch.returned, []);

  release();
  await until(() => !a.orch.running && !a.queue.length, 'X ran');
  assert.deepEqual(t.worked(), ['claude', 'claude', 'gemini'], 'read once after the turn, before X');
  const [work, read] = t.runs.filter((r) => r.agent === 'claude');
  assert.match(task(read.prompt), /skip the fixtures folder/);
  assert.equal(read.sessionId, work.answeredIn, 'its own session, resumed');
  assert.ok(!a.orch.conversation.messages.some((m) => m.steered), 'not marked as taken in');
  assert.deepEqual(t.overlaps, []);
});

test('steer: waiting in the adapter for its turn to be written, it can still be taken back and is never read (P01S25C03)', async () => {
  const t = team({ steer: { claude: 'waiting' } });
  const a = t.chat();
  const release = t.hold('claude');
  void send(a, '@claude sort the test data');
  await until(() => t.worked().includes('claude'), 'Claude at work');
  await send(a, '@claude skip the fixtures folder', true);
  const [f] = a.orch.conversation.followups!;
  assert.deepEqual([f.steering, f.sent], [true, undefined]);
  await a.run({ type: 'retract', id: f.id });
  assert.deepEqual(a.orch.returned, [{ id: f.id, text: '@claude skip the fixtures folder' }]);
  release();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual(t.worked(), ['claude']);
  assert.equal(a.orch.returned.length, 1);
});

test('steer: sent to everyone, busy Claude takes its copy mid-turn, busy Gemini reads its own after its turn', async () => {
  const t = team({ steer: { claude: 'adopted' } });
  const a = t.chat();
  const releaseClaude = t.hold('claude');
  const releaseGemini = t.hold('gemini');
  void send(a, '@claude @gemini sort the test data');
  await until(() => t.worked().length === 2, 'both at work');
  await send(a, '@all confirm the test folder path', true);
  await until(() => a.orch.conversation.messages.some((m) => m.steered), 'Claude took it in');
  const asked = a.orch.conversation.messages.filter((m) => m.role === 'user' && messageText(m) === '@all confirm the test folder path');
  assert.equal(asked.length, 1, 'one message in the chat');
  assert.deepEqual(asked[0].steered, ['claude']);
  assert.deepEqual(a.orch.conversation.followups?.map((f) => [f.agent, f.posted]), [['gemini', asked[0].id]], 'Gemini\'s copy still hangs');

  releaseClaude();
  releaseGemini();
  await until(() => !a.orch.running, 'done');
  assert.deepEqual(t.worked(), ['claude', 'gemini', 'codex', 'gemini'], 'Codex aside, Gemini reads after its turn, Claude not again');
  assert.equal(users(a).filter((u) => u === '@all confirm the test folder path').length, 1, 'never shown twice');
});

test('codex steer: an uncertain copy survives another member exhausting quota, and the queue still drains', async () => {
  const t = team({ steer: { codex: 'unconfirmed' }, errors: { gemini: () => 'You have hit your usage limit reached|1900000000' } });
  const a = t.chat();
  const releaseCodex = t.hold('codex');
  const releaseGemini = t.hold('gemini');
  void send(a, '@codex @gemini sort the test data');
  await until(() => t.worked().length === 2, 'both at work');
  await send(a, '@claude ordinary queue');
  await send(a, '@codex @gemini add a summary', true);
  releaseCodex();
  await until(() => !workOf(a, 'codex'), 'Codex finished');
  const card = a.orch.conversation.followups?.find((f) => f.agent === 'codex');
  assert.ok(card?.unconfirmed);
  const restored = t.chat();
  restored.orch.load(JSON.parse(JSON.stringify(a.orch.conversation)));
  assert.deepEqual(restored.orch.returned, [], 'the other copy must not return the uncertain text on reload');
  assert.deepEqual(restored.orch.conversation.followups, [card]);
  releaseGemini();
  await until(() => !a.orch.running && !a.queue.length, 'ordinary queued message ran');
  assert.deepEqual(t.worked(), ['codex', 'gemini', 'claude']);
  assert.deepEqual(a.orch.returned, []);
  assert.deepEqual(a.orch.conversation.followups, [card]);
  assert.deepEqual(hanging(a), [['@codex @gemini add a summary', 'codex']]);
});

test('guide fix: a steer stays after intervening side answers and each run continues below it once', () => {
  const row = (id: string, role: 'user' | 'agent', ...texts: string[]): Conversation['messages'][number] => ({
    id, role, createdAt: 0, status: 'done', parts: texts.map((text) => ({ type: 'text', text })),
  });
  const a = row('a', 'agent', 'A0', 'A1', 'A2');
  const b = row('b', 'agent', 'B0', 'B1');
  const side = row('s', 'agent', 'side answer');
  side.side = true;
  const chat = [a, b, row('q', 'user', 'aside'), side, row('u', 'user', 'guide'), row('v', 'user', 'second')];
  a.splits = [{ at: 1, message: 'u' }, { at: 2, message: 'v' }];
  b.splits = [{ at: 1, message: 'u' }];
  const stored = JSON.stringify(chat);
  for (const messages of [chat, JSON.parse(stored)]) {
    const rows = messageRows(messages);
    assert.deepEqual(rows.map(({ message, piece }) => (piece?.parts ?? message.parts)[0]),
      ['A0', 'B0', 'aside', 'side answer', 'guide', 'A1', 'B1', 'second', 'A2'].map((text) => ({ type: 'text', text })));
    assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
    assert.deepEqual(rows.filter((r) => r.message.id === 'a').map((r) => [r.piece?.first, r.piece?.last]),
      [[true, false], [false, false], [false, true]]);
  }
  assert.equal(JSON.stringify(chat), stored);
  const empty = row('empty', 'agent');
  empty.splits = [{ at: 0, message: 'u' }, { at: 0, message: 'v' }];
  assert.deepEqual(messageRows([empty, ...chat.slice(2)]).map((r) => r.message.id), ['q', 's', 'u', 'v', 'empty']);
});

test('pending rows: one entry per message until its last reader, with a shared lock and delivery warning', () => {
  const first: Followup = { id: '1', text: 'look here', createdAt: 1, agent: 'gemini', work: 'g' };
  const writing: Followup = { ...first, agent: 'claude', work: 'c', steering: true, sent: true };
  const unknown: Followup = { ...first, agent: 'codex', work: 'x', unconfirmed: true };
  const next: Followup = { ...first, id: '2', createdAt: 2 };
  const rows = pendingRows([first, writing, unknown, next, { ...first, id: '3', back: true }], []);
  assert.deepEqual(rows.map((row) => row.id), ['1', '2']);
  assert.deepEqual(rows[0], { kind: 'guide', id: '1', text: first.text, copies: [first, writing, unknown], sentTo: ['claude'], unconfirmed: true });

  // The first reader has put the text in the chat. Others still need their own pending status.
  const remaining = [{ ...first, posted: 'user' }, { ...unknown, posted: 'user' }];
  assert.deepEqual(pendingRows(remaining, []), [
    { kind: 'guide', id: '1', text: first.text, copies: remaining, sentTo: [], unconfirmed: true },
  ]);
  assert.deepEqual(pendingRows([{ ...first, back: true }], []), []);
});

test('pending rows: routing and guides precede the queue, preserving order, identity and handoff actions', () => {
  const routing: Followup = { id: 'a', text: 'check', createdAt: 1 };
  const guide: Followup = { id: 'b', text: 'check', createdAt: 2, agent: 'codex', steering: true };
  const queue = [{ id: 'c', text: 'wait', recipients: ['claude' as const] }, { id: 'd', text: 'wait' }, { id: 'e', text: 'review', handoff: true }];
  assert.deepEqual(pendingRows([routing, guide], queue), [
    { kind: 'guide', id: 'a', text: 'check', copies: [routing], sentTo: [], unconfirmed: false },
    { kind: 'guide', id: 'b', text: 'check', copies: [guide], sentTo: [], unconfirmed: false },
    { ...queue[0], kind: 'queue' }, { ...queue[1], kind: 'queue' }, { ...queue[2], kind: 'handoff' },
  ]);
  assert.deepEqual(pendingRows(undefined, queue).map((row) => row.id), ['c', 'd', 'e']);
});
