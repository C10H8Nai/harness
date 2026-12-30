import assert from 'node:assert/strict';
import test from 'node:test';
import { Orchestrator } from '../core/orchestrator';
import { nullLogger } from '../core/proc';
import { en } from '../core/prompts/en';
import { ru } from '../core/prompts/ru';
import { zhTW } from '../core/prompts/zhTW';
import { Router } from '../core/router';
import { chatToSave, hidePartialSuggestion, MAX_SUGGESTION_LENGTH, PREDICT_TRIGGER, splitSuggestion, SUGGESTION_EXAMPLE, WORK_NAME_EXAMPLE } from '../core/suggestion';
import { AGENT_IDS, messageText, type AgentAdapter, type AgentId, type Prefs, type RunRequest, type ViewState } from '../core/types';
import { TelegramBridge, type Bot } from '../host/telegram/bridge';
import { pageSuggestion } from '../webview/suggestion';

test('nai: a message taken into a turn (P01S04C03) keeps the suggestion of the reply that took it in', () => {
  const reply = { id: 'r', role: 'agent', agent: 'claude', parts: [], status: 'done', suggestion: 'Run the tests', createdAt: 0 };
  const asked = { id: 'u', role: 'user', parts: [{ type: 'text', text: 'skip the fixtures' }], status: 'done', steered: ['claude'], createdAt: 0 };
  const page = (messages: unknown[]) => pageSuggestion({ conversation: { messages }, running: false, queue: [] } as never);
  assert.equal(page([reply, asked]), 'Run the tests');
  assert.equal(page([reply, { ...asked, steered: undefined }]), undefined, 'a message of its own still waits for its answer');
});

test('only a complete, nonempty suggestion at the end of a reply is extracted', () => {
  assert.deepEqual(splitSuggestion('A reply.\r\n  <!-- NeXt \t:  Try   the\r\n other case.  -->\r\n \t'), {
    text: 'A reply.', suggestion: 'Try the other case.',
  });
  for (const text of [
    ' plain text \n\n',
    'Inline <!-- next: no -->',
    '<!-- note: no -->',
    '<!-- next: not yet',
    '<!-- next: earlier -->\nAnother line.',
    '<!-- next: earlier --> other text -->',
    '~~~html\n<!-- next: example -->\n~~~',
  ]) {
    assert.deepEqual(splitSuggestion(text), { text });
  }
  assert.deepEqual(splitSuggestion('<!-- next: earlier -->\nReply\n<!-- next: Yes -->'), {
    text: '<!-- next: earlier -->\nReply', suggestion: 'Yes',
  });
  const emoji = '🍵'.repeat(MAX_SUGGESTION_LENGTH);
  assert.equal(splitSuggestion('<!-- next: ' + emoji + 'x -->').suggestion, emoji);
  assert.deepEqual(splitSuggestion('Reply\n<!-- next:   -->'), { text: 'Reply' });
  // With a name for the chat's work (P01S34 D3), in either order and on one line or two.
  const [work, next] = ['<!-- work: 登入驗證 -->', '<!-- next: Add tests. -->'];
  for (const end of [`${work}\n${next}`, `${next}\n\n${work}\n`, `${work} ${next}`]) {
    assert.deepEqual(splitSuggestion(`Reply\n${end}`), { text: 'Reply', work: '登入驗證', suggestion: 'Add tests.' }, end);
  }
  assert.deepEqual(splitSuggestion(`Reply\n${work}`), { text: 'Reply', work: '登入驗證' });
  assert.deepEqual(splitSuggestion('Reply\n<!-- work: old -->\n<!-- work: new -->'), { text: 'Reply', work: 'new' });
  for (const text of [`Reply ${work} ${next}`, `${work}\nAnother line.`, `~~~html\n${work}\n~~~`]) assert.deepEqual(splitSuggestion(text), { text });
  // An example in code is the reply's own text, whether or not its fence is closed yet. What follows it still counts.
  for (const code of [`Like this:\n\n    ${work}`, `Like this:\n\n\t${next}`, `\`\`\`html\n${work}`, `1. Write:\n\n   ~~~\n   ${work}`]) {
    assert.deepEqual([splitSuggestion(code), hidePartialSuggestion(code), hidePartialSuggestion(code.slice(0, -6))], [{ text: code }, code, code.slice(0, -6)]);
  }
  for (const code of [`Like this:\n\n    ${work}`, `\`\`\`html\n${next}\n\`\`\``]) {
    assert.deepEqual(splitSuggestion(`${code}\n\n<!-- work: Real name -->\n${next}`), { text: code, work: 'Real name', suggestion: 'Add tests.' });
  }
  // Four spaces going on with a paragraph aren't code.
  assert.deepEqual(splitSuggestion(`Reply\n    ${work}`), { text: 'Reply', work: '登入驗證' });
});

test('streaming hides every prefix of a wrapped trailer but restores a comment followed by prose', () => {
  const body = 'We can do that.';
  const trailer = '<!-- next: Ask me\nwhich one. -->';
  for (let end = 1; end <= trailer.length; end++) {
    assert.equal(hidePartialSuggestion(body + '\n' + trailer.slice(0, end)), body);
  }
  assert.equal(hidePartialSuggestion(body + '\n' + trailer + '\n\n'), body);
  for (const both of ['<!-- work: Login checks -->\n<!-- next: Use x < 2. -->', '<!-- work: Login checks --> <!-- next: Go on. -->']) {
    for (let end = 1; end <= both.length; end++) assert.equal(hidePartialSuggestion(body + '\n' + both.slice(0, end)), body, both.slice(0, end));
  }
  for (const text of [body, 'Use x < 2.', 'Inside <!-- next: example -->', trailer + '\nActual reply.']) {
    assert.equal(hidePartialSuggestion(text), text);
  }
});

const prefs: Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: false };

function team(run: (agent: AgentId, ...args: Parameters<AgentAdapter['run']>) => ReturnType<AgentAdapter['run']>, fromPhone?: () => boolean) {
  const calls: { agent: AgentId; req: RunRequest }[] = [];
  function adapter(id: AgentId): AgentAdapter {
    return {
      id,
      detect: async () => ({ id, installed: true }),
      run(req, emit, signal) {
        calls.push({ agent: id, req });
        return run(id, req, emit, signal);
      },
    };
  }
  const adapters = { claude: adapter('claude'), codex: adapter('codex'), gemini: adapter('gemini') };
  const router = new Router(() => ({ classifier: 'heuristic', affinity: {}, models: {}, strengths: {} }), adapters, process.cwd);
  const orch = new Orchestrator({
    adapters, router, log: nullLogger, cwd: process.cwd, available: () => [...AGENT_IDS], limits: () => ({}),
    onLimits() {}, onExhausted() {}, onRunEnd() {}, onChange() {}, onSettled() {},
    hasQueued: () => false, maxIterations: () => 1, maxHandoffs: () => 2, fromPhone,
  });
  return { orch, calls };
}

test('a suggested mention remains metadata across handoffs, context replay and persistence', async () => {
  const { orch, calls } = team(async (agent, _req, emit) => {
    if (agent !== 'claude') return { ok: true, text: 'Reviewed.' };
    emit({ kind: 'text', delta: 'Checked.' });
    emit({ kind: 'tool', id: 'read', name: 'Read' });
    emit({ kind: 'tool_done', id: 'read', ok: true });
    emit({ kind: 'text', delta: 'Summary.\n<!-- next: @gemini ' });
    emit({ kind: 'text', delta: 'verify the draft. -->' });
    return { ok: true, text: '', sessionId: 'existing-thread' };
  });
  await orch.send('@claude inspect', prefs);
  const answer = orch.conversation.messages.at(-1)!;
  assert.equal(messageText(answer), 'Checked.\n\nSummary.');
  assert.equal(answer.parts[1].type, 'tool');
  assert.equal(answer.suggestion, '@gemini verify the draft.');
  assert.deepEqual(calls.map((c) => c.agent), ['claude']);
  orch.load(JSON.parse(JSON.stringify(orch.conversation)));
  assert.equal(orch.conversation.messages.at(-1)?.suggestion, answer.suggestion);
  await orch.send('@codex review', prefs);
  assert.match(calls[1].req.prompt, /Summary\./);
  assert.doesNotMatch(calls[1].req.prompt, /<!-- next: @gemini|verify the draft/);
  await orch.send('@claude continue', prefs);
  assert.equal(calls[2].req.sessionId, 'existing-thread');
  assert.ok(calls[2].req.prompt.includes(en.predictRule));
});

test('members learn the rule; only the turn that ends the round is asked, and keeps its suggestion (P01S27 D4)', async () => {
  const { orch, calls } = team(async (_agent, req) => ({
    ok: true, text: req.ephemeral ? 'Agreed.\n<!-- next: Show the plan. -->' : 'My answer.\n<!-- next: Not the user\'s turn. -->',
  }));
  await orch.send('Discuss the options', { ...prefs, mode: 'brainstorm' });
  // The summary follows the answers: they aren't asked, and what they write anyway is dropped, not kept. These CLIs have
  // no place for standing rules, so the rule comes only with the turn that asks, once.
  assert.deepEqual(calls.map((c) => c.req.prompt.split('\n').includes(PREDICT_TRIGGER)), [false, false, false, true]);
  const rule = (c: (typeof calls)[number]) => [c.req.prompt.split(en.predictRule).length - 1, !!c.req.systemPrompt?.includes(en.predictRule)];
  assert.deepEqual(calls.map(rule), [[0, false], [0, false], [0, false], [1, false]]);
  const answers = orch.conversation.messages.filter((m) => m.kind === 'brainstorm');
  assert.deepEqual(answers.map((m) => [messageText(m), m.suggestion]), Array(3).fill(['My answer.', undefined]));
  assert.equal(orch.conversation.messages.at(-1)?.suggestion, 'Show the plan.');
  for (const locale of [en, ru]) {
    assert.ok(locale.predictRule.includes(PREDICT_TRIGGER) && locale.predictRule.replace(PREDICT_TRIGGER, '').includes(SUGGESTION_EXAMPLE));
    assert.match(locale.predictRule, /80/);
  }
});

test('team plans and reports keep their markers outside the visible prose and still act on their blocks', async () => {
  const planBlock = '```team-plan\n{"tasks":[{"id":"check","agent":"codex","task":"Check the version."}]}\n```';
  const statusBlock = '```team-status\n{"status":"done","reason":"Version checked."}\n```';
  const responses = [
    `One check.\n<!-- work: Version check -->\n<!-- next: Show the plan. -->\n${planBlock}`,
    'Version checked.',
    `Check complete.\n<!-- next: Show the result. -->\n${statusBlock}`,
  ];
  const { orch, calls } = team(async () => ({ ok: true, text: responses.shift()! }));
  await orch.send('Check the version as a team.', { ...prefs, mode: 'team' });

  const plan = orch.conversation.messages.find((m) => m.kind === 'plan')!;
  const report = orch.conversation.messages.find((m) => m.kind === 'report')!;
  // The plan has its tasks to follow: only the report is asked, and only it keeps what it suggests (P01S27 D4).
  assert.deepEqual(calls.map((c) => c.req.prompt.split('\n').includes(PREDICT_TRIGGER)), [false, false, true]);
  assert.deepEqual([messageText(plan), plan.suggestion], ['One check.', undefined]);
  assert.deepEqual([messageText(report), report.suggestion], ['Check complete.', 'Show the result.']);
  assert.equal(plan.plan?.find((task) => task.id === 'check')?.status, 'done');
  assert.equal(report.teamStatus?.status, 'done');
  assert.doesNotMatch(calls[1].req.prompt, /Show the plan\./);
  // The plan names the work, long before the report ends the round, so the report isn't asked (P01S34 D3).
  assert.deepEqual(orch.conversation.work, { name: 'Version check', round: 1 });
  assert.deepEqual(calls.map((c) => c.req.prompt.includes(WORK_NAME_EXAMPLE)), [true, false, false]);
});

test('what a lead hides stays hidden while its blocks stream and while it reads what was sent ahead (P01S34C01)', async () => {
  const hidden = /NameX|Never said|team-plan/;
  const gates: (() => void)[] = [];
  const { orch, calls } = team(async (_agent, _req, emit) => {
    const n = calls.length;
    if (n === 1) emit({ kind: 'text', delta: 'One check.\n<!-- work: NameX -->\n<!-- next: Never said. -->\n```team-plan\n{"tasks":[{"id":"check","agent":"codex","task":"Check the version."}]}\n```' });
    // The plan, and the lead reading the message sent ahead to it, wait to be let go.
    if (n === 1 || n === 3) await new Promise<void>((resolve) => { gates.push(resolve); });
    return { ok: true, text: n === 1 ? '' : 'Checked.' };
  });
  const reached = async (n: number) => { while (gates.length < n) await new Promise((r) => setImmediate(r)); };
  const running = orch.send('Check the version as a team.', { ...prefs, mode: 'team' });
  await reached(1);
  const plan = orch.conversation.messages.find((m) => m.kind === 'plan')!;
  assert.match(JSON.stringify(plan), /NameX/);
  assert.equal(messageText(plan), 'One check.');
  assert.doesNotMatch(JSON.stringify(chatToSave(orch.conversation)), /NameX|Never said/);
  assert.match(JSON.stringify(plan), /NameX/, 'the reply itself goes on as it was');
  const idle = AGENT_IDS.find((id) => id !== plan.agent && id !== 'codex')!;
  await orch.ask(`@${idle} quick question`, prefs, [idle]);
  assert.match(calls[1].req.prompt, /One check\./);
  assert.doesNotMatch(calls[1].req.prompt, hidden);

  assert.ok(orch.hang('ahead', 'Mind the date too.', plan.agent!, Date.now()));
  gates[0]();
  await reached(2);
  assert.deepEqual([plan.status, plan.plan, messageText(plan), orch.conversation.work?.name], ['done', undefined, 'One check.', 'NameX']);
  assert.doesNotMatch(JSON.stringify(orch.conversation.messages), hidden);
  gates[1]();
  await running;
  assert.equal(plan.plan?.[0].status, 'done');
  assert.equal(calls.filter((c) => c.agent === 'codex' && /Check the version\.$/m.test(c.req.prompt) && !c.req.prompt.includes('```team-')).length, 1, 'the task ran once');
});

test('members name the work when a round needs it: first to finish, one early correction, then only every fifth round (P01S34 D3)', async () => {
  let write: string | undefined;
  const { orch, calls } = team(async (_agent, _req, emit) => {
    emit({ kind: 'text', delta: `Done.${write ? `\n<!-- work: ${write} -->` : ''}\n<!-- next: Go on. -->` });
    return { ok: true, text: '' };
  });
  const conv = orch.conversation;
  const round = async (name?: string, text = '@claude go on') => {
    write = name;
    const before = calls.length;
    await orch.send(text, prefs);
    const reply = conv.messages.at(-1)!;
    assert.deepEqual([messageText(reply), reply.suggestion], ['Done.', 'Go on.']);
    const [prompt] = calls.slice(before).map((c) => c.req.prompt);
    const ask = (['first', 'revise', 'change'] as const).find((kind) => prompt.includes(en.workName(kind, conv.work?.name === write ? named : conv.work?.name ?? '')));
    named = conv.work?.name ?? '';
    return [ask, named];
  };
  let named = '';
  // Nothing to name yet, the example copied as it is, a name too long for a tab: asked again in the next round.
  assert.deepEqual(await round(), ['first', '']);
  assert.deepEqual(await round('…'), ['first', '']);
  assert.deepEqual(await round('插件跨對話功能討論與規劃'), ['first', '']);
  assert.deepEqual(await round('登入驗證'), ['first', '登入驗證']);
  // Named in the fourth round, so past the early correction. A name nobody asked for is hidden, not taken.
  for (let i = 0; i < 4; i++) assert.deepEqual(await round('別的名字'), [undefined, '登入驗證']);
  assert.deepEqual(await round('報表匯出'), ['change', '報表匯出']);
  conv.name = 'Mine';
  for (let i = 0; i < 5; i++) assert.deepEqual(await round('資料表改版'), [undefined, '報表匯出']);

  // Named in the first round: corrected once by the third.
  orch.load({ ...conv, messages: [], sessions: {}, name: undefined, work: undefined });
  const say = async (name: string) => { write = name; await orch.send('@claude go on', prefs); return orch.conversation.work; };
  assert.deepEqual(await say('One'), { name: 'One', round: 1 });
  assert.deepEqual(await say('Two'), { name: 'Two', round: 2, revised: true });
  assert.deepEqual((await say('Three'))?.name, 'Two');
});

test('the first to finish names the work; a side answer, a stopped one and the phone never do (P01S34 D3)', async () => {
  const finish: (() => void)[] = [];
  let phone = false;
  const names = { claude: 'Slow name', codex: 'Quick name', gemini: 'No name' } as Record<AgentId, string>;
  const { orch, calls } = team(async (agent, _req, emit) => {
    emit({ kind: 'text', delta: `Yes.\n<!-- work: ${names[agent]} -->` });
    await new Promise<void>((resolve) => finish.push(resolve));
    return { ok: true, text: '' };
  }, () => phone);
  const asked = () => calls.map((c) => c.req.prompt.includes(WORK_NAME_EXAMPLE));
  const started = async (n: number) => { while (finish.length < n) await new Promise((r) => setImmediate(r)); };
  phone = true;
  const first = orch.send('@claude from the phone', prefs);
  await started(1);
  finish[0]();
  await first;
  phone = false;
  const work = () => orch.conversation.work?.name;
  assert.deepEqual([asked(), work()], [[false], undefined]);

  const both = orch.send('@claude @codex compare', prefs);
  await started(3);
  const aside = orch.ask('@gemini quick question', prefs, ['gemini']);
  await started(4);
  assert.deepEqual(asked(), [false, true, true, false]);
  finish[3]();
  await aside;
  assert.equal(work(), undefined);
  const byAgent = calls.map((c) => c.agent);
  finish[byAgent.lastIndexOf('codex')]();
  while (orch.conversation.messages.some((m) => m.agent === 'codex' && m.status === 'streaming')) await new Promise((r) => setImmediate(r));
  finish[byAgent.lastIndexOf('claude')]();
  await both;
  assert.equal(work(), 'Quick name');
  assert.ok(orch.conversation.messages.filter((m) => m.role === 'agent').every((m) => messageText(m) === 'Yes.'));

  // Asked and cut off: the line goes, the name isn't taken.
  delete orch.conversation.work;
  const cut = orch.send('@claude again', prefs);
  await started(5);
  orch.stop();
  finish[4]();
  await cut;
  assert.deepEqual([work(), messageText(orch.conversation.messages.at(-1)!)], [undefined, 'Yes.']);
});

test('naming rules say the same in every language, and a chat opened with a discussion is named in its summary (P01S34 D3)', async () => {
  for (const locale of [en, ru, zhTW]) {
    assert.equal(new Set((['first', 'revise', 'change'] as const).map((ask) => locale.workName(ask, 'Now'))).size, 3);
    for (const ask of ['first', 'revise', 'change'] as const) {
      const rule = locale.workName(ask, 'Now');
      assert.ok(rule.startsWith('[Harness] ') && rule.includes(WORK_NAME_EXAMPLE) && rule.includes('`next`'), rule);
      assert.equal(rule.includes('Now'), ask !== 'first');
      // Only a chat without a name may stay without one.
      assert.equal(rule.split('\n').length, ask === 'first' ? 6 : 5);
    }
  }
  const { orch, calls } = team(async (_agent, req) => ({ ok: true, text: `Agreed.\n<!-- work: ${req.ephemeral ? 'Release plan' : 'Too early'} -->` }));
  await orch.send('@all discuss the release', prefs);
  assert.deepEqual(calls.map((c) => c.req.prompt.includes(WORK_NAME_EXAMPLE)), [false, false, false, true]);
  assert.equal(orch.conversation.work?.name, 'Release plan');
  assert.ok(orch.conversation.messages.filter((m) => m.role === 'agent').every((m) => messageText(m) === 'Agreed.'));
});

test('a real handoff quotes the visible request, even if tool events split the suggestion', async () => {
  const { orch, calls } = team(async (agent, _req, emit) => {
    if (agent !== 'claude') return { ok: true, text: 'Reviewed.' };
    emit({ kind: 'text', delta: '@codex check the table.\n<!-- next: Ask' });
    emit({ kind: 'tool', id: 'read', name: 'Read' });
    emit({ kind: 'text', delta: '@gemini later. -->' });
    return { ok: true, text: '' };
  });
  await orch.send('@claude inspect', prefs);
  assert.deepEqual(calls.map((c) => c.agent), ['claude', 'codex']);
  assert.match(calls[1].req.prompt, /check the table/);
  // The reply to a handoff goes back to the user: it is asked for a suggestion too (P01S27 D4).
  assert.ok(calls.every((c) => c.req.prompt.split('\n').includes(PREDICT_TRIGGER)));
  assert.doesNotMatch(calls[1].req.prompt, /next: Ask|@gemini later/);
  assert.equal(orch.conversation.messages.find((m) => m.agent === 'claude')?.suggestion, 'Ask @gemini later.');
});

test('a misplaced suggestion calls no one: only the prose hands off (P01S27C01)', async () => {
  const cases: [string, AgentId[]][] = [
    ['<!-- next: Ask @gemini later. -->\n@codex check the table.', ['claude', 'codex']],
    ['@codex check the table.\n<!-- next: Ask @gemini later. -->\nP.S. tests pass.', ['claude', 'codex']],
    ['All done.\n<!-- next: Ask @gemini later. -->\nP.S. tests pass.', ['claude']],
    ['All done.\n<!-- work: @gemini check -->', ['claude']],
  ];
  for (const [text, called] of cases) {
    const { orch, calls } = team(async (agent) => ({ ok: true, text: agent === 'claude' ? text : 'Reviewed.' }));
    await orch.send('@claude inspect', prefs);
    assert.deepEqual(calls.map((c) => c.agent), called, text);
    // Not at the end, so it isn't a suggestion either.
    assert.equal(orch.conversation.messages.find((m) => m.agent === 'claude')?.suggestion, undefined, text);
  }
  // Nor do its words make the handoff look harder than the request is.
  const tiers: unknown[] = [];
  for (const guess of ['', '\n<!-- next: Refactor this too, it has critical issues. -->']) {
    const { orch } = team(async (agent) => ({ ok: true, text: agent === 'claude' ? `@codex check the table.${guess}\nP.S.` : 'Reviewed.' }));
    await orch.send('@claude inspect', prefs);
    tiers.push(orch.conversation.messages.find((m) => m.agent === 'codex')?.route?.tier);
  }
  assert.equal(tiers[1], tiers[0]);
});

test('failed and stopped runs keep their prose without publishing their trailer', async () => {
  for (const stop of [false, true]) {
    const { orch } = team(async (_agent, _req, emit) => {
      emit({ kind: 'text', delta: 'Partial result.\n<!-- next: Never offer this' + (stop ? '' : ' -->') });
      if (stop) orch.stop();
      return { ok: false, text: '', error: 'Interrupted' };
    });
    await orch.send('@codex inspect', prefs);
    const reply = orch.conversation.messages.at(-1)!;
    assert.equal(reply.status, stop ? 'stopped' : 'error');
    assert.equal(reply.suggestion, undefined);
    assert.equal(messageText(reply), 'Partial result.');
  }
});

test('interrupting or reloading a lead while it writes a team block leaves only its prose', async () => {
  const partial = 'One check.\n<!-- next: Start it. -->\n```team-plan\n{';
  const { orch } = team(async (_agent, _req, emit) => {
    emit({ kind: 'text', delta: partial });
    return { ok: false, text: '', error: 'Interrupted' };
  });
  await orch.send('Check the version as a team.', { ...prefs, mode: 'team' });
  const plan = orch.conversation.messages.find((m) => m.kind === 'plan')!;
  assert.equal(plan.status, 'error');
  assert.equal(messageText(plan), 'One check.');
  assert.equal(plan.suggestion, undefined);

  const saved = structuredClone(orch.conversation);
  const interrupted = saved.messages.find((m) => m.id === plan.id)!;
  interrupted.status = 'streaming';
  interrupted.parts = [{ type: 'text', text: partial }];
  orch.load(saved);
  assert.equal(interrupted.status, 'stopped');
  assert.equal(messageText(interrupted), 'One check.');
  assert.equal(interrupted.suggestion, undefined);
});

test('Telegram sends working status during a stream and only the visible answer on completion', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { orch } = team(async (_agent, _req, emit) => {
    emit({ kind: 'text', delta: 'Public answer.\n<!-- work: Private name -->\n<!-- next: Private suggestion -->' });
    await gate;
    return { ok: true, text: '' };
  });
  const html: string[] = [];
  const bot: Bot = {
    async send(id, text) {
      html.push(text);
      return { chat: { id, type: 'private' }, date: 1, message_id: html.length };
    },
    async edit(_id, _message, text) { html.push(text); },
    async delete() {},
    async answer() {},
    async deleteWebhook() {},
    async setCommands() {},
    getUpdates: (_offset, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve([]), { once: true })),
  };
  const host = {
    state: (): ViewState => ({
      conversation: orch.conversation, history: [], agents: [], running: orch.running,
      prefs, queue: [], trusted: true, locale: 'en', telegram: { state: 'on' },
    }),
    async post() {},
    locate: () => undefined,
  };
  const bridge = new TelegramBridge({ bot, host, log: nullLogger, chatId: 1, onPaired() {}, onUnauthorized() {} });
  async function sync() {
    bridge.schedule();
    t.mock.timers.tick(1000);
    await bridge.flushed();
  }
  bridge.start();
  try {
    const running = orch.send('@claude proceed', prefs);
    assert.equal(messageText(orch.conversation.messages.at(-1)!), 'Public answer.');
    await sync();
    assert.ok(html.some((s) => s.includes('⏳')));
    assert.ok(html.every((s) => !s.includes('Public answer')));
    release();
    await running;
    await sync();
    assert.ok(html.some((s) => s.includes('Public answer.')));
    assert.ok(html.every((s) => !/next:|work:|Private/.test(s)));
  } finally {
    release();
    bridge.stop();
  }
});
