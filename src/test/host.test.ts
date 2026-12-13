// Extension host end-to-end: activation → webview → chat flows, with `vscode` mocked and
// fake CLIs replaying recorded streams (no quota spent).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fakeCli, fakeCliSeq, fakeReplyCli } from './helpers';
import type { ViewState } from '../core/types';
import { activate } from '../extension';
import * as vscode from './vscode-mock';

// Hermetic: no quota from this machine's own Codex sessions.
process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'harness-codex-'));

async function until<T>(fn: () => T | undefined, what: string, ms = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Activates the extension in a fresh temp workspace with fake CLIs and opens the chat view. */
function startHost(settings: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'harness-host-'));
  vscode.mock.workspaceDir = join(root, 'project');
  mkdirSync(vscode.mock.workspaceDir);
  vscode.mock.settings = {
    'harness.agents.claude.path': fakeCli('claude-stream.jsonl'),
    'harness.agents.codex.path': fakeCli('codex-stream.jsonl'),
    'harness.agents.gemini.path': fakeCli('gemini-stream.jsonl'),
    'harness.routing.classifier': 'heuristic',
    // The flows below check Russian texts; the English UI has its own test.
    'harness.language': 'ru',
    ...settings,
  };
  const context: any = {
    subscriptions: [],
    extensionUri: vscode.Uri.file(resolve(__dirname, '..')),
    globalStorageUri: vscode.Uri.file(join(root, 'global')),
    storageUri: vscode.Uri.file(join(root, 'workspace')),
    globalState: vscode.memento(),
    workspaceState: vscode.memento(),
    secrets: vscode.secretStorage(),
  };

  activate(context);
  const webview = vscode.fakeWebview();
  vscode.mock.viewProviders.get('harness.chat').resolveWebviewView({ webview, onDidDispose: () => {} });
  const states = () => webview.posted.filter((m) => m.type === 'state').map((m) => m.state as ViewState);
  const last = () => states().at(-1);
  const dispose = () => {
    for (const d of context.subscriptions) d.dispose?.();
  };
  return { root, webview, last, dispose, context };
}

test('extension host: chat, mentions, brainstorm, review, persistence', async () => {
  const { root, webview, last, dispose } = startHost();
  assert.match(webview.html, /Content-Security-Policy/);

  const idle = (n: number) => () => {
    const s = last();
    return s && !s.running && s.conversation.messages.filter((m) => m.role !== 'system').length >= n ? s : undefined;
  };

  webview.send({ type: 'ready' });
  const ready = await until(() => (last()?.agents.every((a) => a.installed) ? last() : undefined), 'agents detected');
  assert.equal(ready.workspace, 'test-project');
  assert.equal(ready.prefs.mode, 'auto');

  const prefs = { mode: 'auto', profile: 'balanced', autonomy: 'readonly' };

  // Auto-routed (heuristic): a code question goes to Codex.
  webview.send({ type: 'send', text: 'почини баг в функции парсинга', prefs });
  let s = await until(idle(2), 'auto-routed answer');
  let answer = s.conversation.messages[1];
  assert.equal(answer.agent, 'codex');
  assert.equal(answer.status, 'done', answer.error);
  assert.equal(answer.route?.via, 'heuristic');
  assert.equal(answer.route?.model, 'gpt-6.1-sol');
  assert.ok(answer.parts.some((p) => p.type === 'tool'));
  assert.equal(s.conversation.title, 'почини баг в функции парсинга');

  // Explicit mention.
  webview.send({ type: 'send', text: '@gemini посмотри', prefs });
  s = await until(idle(4), 'mention answer');
  answer = s.conversation.messages.filter((m) => m.role !== 'system')[3];
  assert.equal(answer.agent, 'gemini');
  assert.equal(answer.route?.via, 'mention');
  assert.equal(answer.parts.find((p) => p.type === 'text')?.type, 'text');

  // Brainstorm: three answers + a synthesis in one round.
  webview.send({ type: 'send', text: 'что улучшить?', prefs: { ...prefs, mode: 'brainstorm' } });
  s = await until(idle(9), 'brainstorm + synthesis');
  const round = s.conversation.messages.filter((m) => m.kind === 'brainstorm');
  assert.equal(round.length, 3);
  assert.ok(round.every((m) => m.route?.autonomy === 'readonly' && m.round === round[0].round));
  const synthesis = s.conversation.messages.find((m) => m.kind === 'synthesis');
  assert.equal(synthesis?.status, 'done', synthesis?.error);
  assert.equal(synthesis?.round, round[0].round);

  // Cross-review goes to a different vendor.
  const codexAnswer = s.conversation.messages[1];
  webview.send({ type: 'review', id: codexAnswer.id });
  s = await until(idle(10), 'review');
  const review = s.conversation.messages.find((m) => m.kind === 'review');
  assert.ok(review && review.agent !== 'codex' && review.replyTo === codexAnswer.id);

  // Queue while running: the second message only starts after the first is answered.
  webview.send({ type: 'send', text: '@claude один', prefs });
  webview.send({ type: 'send', text: '@claude два', prefs });
  s = await until(idle(14), 'queue drained');
  assert.equal(s.queue.length, 0);
  const tail = s.conversation.messages.filter((m) => m.role !== 'system').slice(-4);
  assert.deepEqual(
    tail.map((m) => (m.role === 'user' ? m.parts.map((p: any) => p.text).join('') : m.agent)),
    ['@claude один', 'claude', '@claude два', 'claude'],
  );

  // Sessions are kept per agent; history is persisted per workspace.
  const conv = s.conversation;
  assert.ok(conv.sessions.claude?.id && conv.sessions.codex?.id && conv.sessions.gemini?.id);
  await until(() => (last()?.history.length === 1 ? last() : undefined), 'saved to history');
  assert.equal(readdirSync(join(root, 'workspace', 'conversations')).length, 1);

  // File references open in the editor.
  webview.send({ type: 'openFile', path: 'package.json:3' });
  await until(() => vscode.mock.opened.length > 0 || vscode.mock.warnings.length > 0, 'openFile handled');

  // New chat, then reopen the saved one.
  webview.send({ type: 'newChat' });
  await until(() => (last()?.conversation.messages.length === 0 ? last() : undefined), 'new chat');
  webview.send({ type: 'openChat', id: conv.id });
  await until(() => (last()?.conversation.id === conv.id ? last() : undefined), 'reopened chat');

  dispose();
});

test('english UI: the view state, page language, handoff prompt and labels follow harness.language', async () => {
  const prefs = { mode: 'auto', profile: 'balanced', autonomy: 'readonly' };
  const { last, webview, dispose } = startHost({ 'harness.language': 'en', 'harness.agents.codex.path': fakeCli('codex-handoff.jsonl') });
  assert.match(webview.html, /<html lang="en">/);
  webview.send({ type: 'ready' });
  const ready = await until(() => (last()?.agents.every((a) => a.installed) ? last() : undefined), 'agents detected');
  assert.equal(ready.locale, 'en');

  webview.send({ type: 'send', text: '@codex fix the parser', prefs });
  const s = await until(() => {
    const st = last();
    return st && !st.running && st.conversation.messages.filter((m) => m.role !== 'system').length >= 3 ? st : undefined;
  }, 'codex → claude');
  const [, codex, claude] = s.conversation.messages.filter((m) => m.role !== 'system');
  assert.equal(codex.route?.reason, 'by mention');
  assert.equal(claude.subtitle, 'asked by Codex');
  assert.match(claude.prompt ?? '', /^Codex addressed you in the team chat:[\s\S]*@Claude, проверь[\s\S]*Respond to what is addressed to you/);
  dispose();
});

test('handoff: an agent that @mentions a colleague passes the turn; the relay stops at the limit', async () => {
  const prefs = { mode: 'auto', profile: 'balanced', autonomy: 'readonly' };
  const visible = (s: ViewState) => s.conversation.messages.filter((m) => m.role !== 'system');
  const idle = (n: number) => () => {
    const s = last();
    return s && !s.running && visible(s).length >= n ? s : undefined;
  };
  let { last, webview, dispose } = startHost({ 'harness.agents.codex.path': fakeCli('codex-handoff.jsonl') });
  webview.send({ type: 'ready' });
  await until(() => (last()?.agents.every((a) => a.installed) ? last() : undefined), 'agents detected');

  // Codex asks Claude to check its work; mentions inside code and quotes don't count.
  webview.send({ type: 'send', text: '@codex исправь парсер', prefs });
  let s = await until(idle(3), 'codex → claude');
  let [, codex, claude] = visible(s);
  assert.equal(codex.agent, 'codex');
  assert.equal(claude.agent, 'claude');
  assert.equal(claude.status, 'done', claude.error);
  assert.equal(claude.replyTo, codex.id);
  assert.equal(claude.subtitle, 'по просьбе Codex');
  assert.match(claude.prompt ?? '', /Codex обратился к тебе[\s\S]*@Claude, проверь/);
  assert.equal(claude.route?.tier, codex.route?.tier, 'the handoff keeps the level of the work it continues');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(visible(last()!).length, 3, 'Claude mentioned nobody: the relay ends; Gemini is not called');
  dispose();

  // Codex and Gemini keep calling each other: the relay stops after maxHandoffs rounds and asks the CEO.
  ({ last, webview, dispose } = startHost({
    'harness.agents.codex.path': fakeCli('codex-ping.jsonl'),
    'harness.agents.gemini.path': fakeCli('gemini-handoff.jsonl'),
    'harness.team.maxHandoffs': 2,
  }));
  webview.send({ type: 'ready' });
  await until(() => (last()?.agents.every((a) => a.installed) ? last() : undefined), 'agents detected');
  webview.send({ type: 'send', text: '@codex начни', prefs });
  s = await until(idle(4), 'ping-pong');
  assert.deepEqual(visible(s).map((m) => m.agent ?? 'CEO'), ['CEO', 'codex', 'gemini', 'codex']);
  const notice = s.conversation.messages.at(-1)!;
  assert.equal(notice.role, 'system');
  assert.match(notice.parts.map((p: any) => p.text).join(''), /2 раз подряд.*Gemini \(зовёт Codex\)/);
  dispose();
});

test('restricted mode: the chat opens but agents do not run until the folder is trusted', async () => {
  vscode.mock.trusted = false;
  const { webview, last, dispose } = startHost();
  try {
    webview.send({ type: 'ready' });
    const s = await until(() => (last()?.agents.every((a) => a.installed) ? last() : undefined), 'agents detected');
    assert.equal(s.trusted, false);
    webview.send({ type: 'send', text: '@claude привет', prefs: { mode: 'auto', profile: 'balanced', autonomy: 'readonly' } });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(last()!.conversation.messages.length, 0);
    assert.equal(last()!.running, false);
  } finally {
    vscode.mock.trusted = true;
    dispose();
  }
});

test('team mode: the lead plans, the team executes in dependency order, the lead reports', async () => {
  const { webview, last, dispose } = startHost({ 'harness.agents.claude.path': fakeCli('claude-plan.jsonl') });
  try {
    webview.send({ type: 'ready' });
    await until(() => (last()?.agents.every((a) => a.installed) ? last() : undefined), 'agents detected');
    webview.send({ type: 'send', text: 'Сделайте клон asana', prefs: { mode: 'team', profile: 'balanced', autonomy: 'auto' } });
    const s = await until(() => {
      const st = last();
      return st && !st.running && st.conversation.messages.some((m) => m.kind === 'report' && m.status !== 'streaming') ? st : undefined;
    }, 'team run finished');

    const msgs = s.conversation.messages;
    const plan = msgs.find((m) => m.kind === 'plan')!;
    assert.equal(plan.agent, 'claude', 'planning affinity picks Claude as the lead');
    assert.ok(!plan.parts.some((p: any) => p.type === 'text' && p.text.includes('```team-plan')), 'plan block is hidden from the chat');
    assert.deepEqual(plan.plan?.map((t) => [t.id, t.agent, t.status]), [['t1', 'codex', 'done'], ['t2', 'gemini', 'done'], ['t3', 'claude', 'done']]);

    const exec = (id: string) => msgs.find((m) => m.id === plan.plan!.find((t) => t.id === id)!.messageId)!;
    for (const id of ['t1', 't2', 't3']) {
      const m = exec(id);
      assert.equal(m.kind, 'task');
      assert.equal(m.taskId, id);
      assert.equal(m.replyTo, plan.id);
      assert.equal(m.status, 'done', m.error);
      assert.ok(m.prompt?.includes(plan.plan!.find((t) => t.id === id)!.task));
    }
    assert.ok(exec('t3').createdAt >= exec('t1').endedAt!, 't3 waits for its dependency');
    assert.equal(exec('t1').route?.model, 'gpt-6.1-sol');

    const report = msgs.find((m) => m.kind === 'report')!;
    assert.equal(report.agent, 'claude');
    assert.equal(report.status, 'done', report.error);
    assert.ok(report.prompt?.includes('t1 · Codex'));
  } finally {
    dispose();
  }
});

const TEAM_PREFS = { mode: 'team', profile: 'balanced', autonomy: 'auto', autopilot: true };
const AUTOPILOT_SEQ = ['claude-autopilot-plan.jsonl', 'claude-autopilot-continue.jsonl', 'claude-autopilot-done.jsonl'];

test('autopilot: the team keeps iterating until the lead says the goal is reached', async () => {
  const { webview, last, dispose } = startHost({ 'harness.agents.claude.path': fakeCliSeq(AUTOPILOT_SEQ) });
  try {
    webview.send({ type: 'ready' });
    await until(() => (last()?.agents.every((a) => a.installed) ? last() : undefined), 'agents detected');
    webview.send({ type: 'send', text: 'Сделайте API и макеты', prefs: TEAM_PREFS });
    const s = await until(() => {
      const st = last();
      return st && !st.running && st.conversation.messages.some((m) => m.teamStatus?.status === 'done') ? st : undefined;
    }, 'goal reached', 15_000);

    const msgs = s.conversation.messages.filter((m) => m.role !== 'system');
    assert.deepEqual(
      msgs.map((m) => [m.kind ?? 'user', m.agent ?? 'ceo', m.iteration ?? 0]),
      [
        ['user', 'ceo', 0],
        ['plan', 'claude', 1],
        ['task', 'codex', 1],
        ['task', 'gemini', 1],
        ['report', 'claude', 1],
        ['task', 'codex', 2],
        ['report', 'claude', 2],
      ],
    );
    const [first, second] = msgs.filter((m) => m.kind === 'report');
    assert.equal(first.teamStatus?.status, 'continue');
    assert.deepEqual(first.plan?.map((t) => [t.id, t.status]), [['b1', 'done']]);
    assert.ok(!first.parts.some((p: any) => p.type === 'text' && p.text.includes('```team-')), 'blocks are hidden');
    assert.ok(msgs[5].subtitle?.startsWith('итерация 2 · 1/1'));
    assert.equal(msgs[5].replyTo, first.id);
    assert.equal(second.teamStatus?.status, 'done');
    assert.ok(msgs.slice(1).every((m) => m.goal === msgs[0].id));
    assert.ok(!s.conversation.messages.some((m) => m.role === 'system'), 'no stop notices');
  } finally {
    dispose();
  }
});

test('autopilot: stops at the iteration limit; «Ещё итерация» runs the plan the lead already made', async () => {
  const { webview, last, dispose } = startHost({
    'harness.agents.claude.path': fakeCliSeq(AUTOPILOT_SEQ),
    'harness.team.maxIterations': 1,
  });
  try {
    webview.send({ type: 'ready' });
    await until(() => (last()?.agents.every((a) => a.installed) ? last() : undefined), 'agents detected');
    webview.send({ type: 'send', text: 'Сделайте API и макеты', prefs: TEAM_PREFS });
    let s = await until(() => {
      const st = last();
      return st && !st.running && st.conversation.messages.some((m) => m.role === 'system') ? st : undefined;
    }, 'stopped at the limit');
    const report = s.conversation.messages.find((m) => m.kind === 'report')!;
    assert.match(messageTextOf(s.conversation.messages.find((m) => m.role === 'system')!), /лимит итераций \(1\)/);
    assert.deepEqual(report.plan?.map((t) => t.status), ['pending']);

    webview.send({ type: 'continueTeam', id: report.id });
    s = await until(() => {
      const st = last();
      return st && !st.running && st.conversation.messages.some((m) => m.teamStatus?.status === 'done') ? st : undefined;
    }, 'continued to the goal');
    const continued = s.conversation.messages.find((m) => m.id === report.id)!;
    assert.deepEqual(continued.plan?.map((t) => t.status), ['done']);
    assert.equal(s.conversation.messages.filter((m) => m.kind === 'plan').length, 1, 'no re-planning: the ready plan was used');
  } finally {
    dispose();
  }
});

test('quota: the header shows what each CLI reports; a click on a card re-reads it', async () => {
  const { webview, last, dispose } = startHost({
    'harness.agents.claude.path': fakeReplyCli('claude-usage.json'),
    'harness.agents.codex.path': fakeReplyCli('codex-app-server.jsonl'),
    'harness.agents.gemini.path': fakeReplyCli('agy-usage.json'),
  });
  try {
    webview.send({ type: 'ready' });
    const limits = () => {
      const agents = last()?.agents;
      return agents?.every((a) => a.limits) ? Object.fromEntries(agents.map((a) => [a.id, a.limits!])) : undefined;
    };
    const first = await until(limits, 'quota of all three agents');
    assert.equal(first.claude.fiveHour?.usedPercent, 44);
    assert.equal(first.codex.fiveHour, null, 'Codex on Pro: no 5-hour window');
    assert.equal(first.codex.weekly?.usedPercent, 2);
    assert.equal(Math.round(first.gemini.weekly!.usedPercent), 6);

    webview.send({ type: 'command', command: 'limits' });
    await until(() => limits()!.gemini.updatedAt > first.gemini.updatedAt || undefined, 're-read on click');
  } finally {
    dispose();
  }
});

function messageTextOf(m: { parts: any[] }): string {
  return m.parts.map((p) => p.text ?? '').join('');
}

test('quota: an agent that runs out mid-plan hands its task over, sits out, and «Передать другому» re-routes its failed work', async () => {
  const { webview, last, dispose } = startHost({
    'harness.agents.claude.path': fakeCli('claude-plan.jsonl'),
    'harness.agents.gemini.path': fakeCli('gemini-quota.jsonl'),
  });
  const visible = (s: ViewState) => s.conversation.messages.filter((m) => m.role !== 'system');
  const notices = (s: ViewState) => s.conversation.messages.filter((m) => m.role === 'system').map(messageTextOf);
  try {
    webview.send({ type: 'ready' });
    await until(() => (last()?.agents.every((a) => a.installed) ? last() : undefined), 'agents detected');
    const started = Date.now() / 1000;
    webview.send({ type: 'send', text: 'Сделайте клон asana', prefs: { mode: 'team', profile: 'balanced', autonomy: 'auto', autopilot: false } });
    let s = await until(() => {
      const st = last();
      return st && !st.running && st.conversation.messages.some((m) => m.kind === 'report' && m.status !== 'streaming') ? st : undefined;
    }, 'team run finished');

    // Gemini's design task failed on quota; Claude (next in design affinity) redid it after its own task.
    const plan = s.conversation.messages.find((m) => m.kind === 'plan')!;
    assert.deepEqual(plan.plan?.map((t) => [t.id, t.agent, t.status]), [['t1', 'codex', 'done'], ['t2', 'claude', 'done'], ['t3', 'claude', 'done']]);
    const failed = s.conversation.messages.find((m) => m.agent === 'gemini')!;
    assert.equal(failed.status, 'error');
    assert.equal(failed.outOfQuota, true);
    assert.deepEqual(failed.usage, { input: 120000, output: 1200, cached: 0 }, "this run's tokens, not the conversation's 62.7M");
    const redo = s.conversation.messages.find((m) => m.id === plan.plan![1].messageId)!;
    assert.equal(redo.agent, 'claude');
    assert.match(redo.prompt ?? '', /^Эту задачу начал Gemini, но у него кончился лимит подписки/);
    assert.equal(redo.route?.reason, 'вместо Gemini: у него кончился лимит');
    assert.ok(notices(s).some((n) => /«Макеты экранов»: у Gemini кончился лимит \(сброс .+\) — задачу берёт Claude\./.test(n)), notices(s).join('\n'));

    // The header shows Gemini as out of quota until the reset from the error, not from /usage.
    const gemini = s.agents.find((a) => a.id === 'gemini')!;
    const back = gemini.limits?.exhausted?.until ?? 0;
    assert.ok(Math.abs(back - (started + 163 * 3600 + 58 * 60 + 6)) < 30, String(back));
    assert.match(gemini.limits!.exhausted!.message, /^Individual quota reached/);

    // A brainstorm goes on without Gemini.
    webview.send({ type: 'send', text: 'что дальше?', prefs: { mode: 'brainstorm', profile: 'balanced', autonomy: 'readonly' } });
    s = await until(() => (last()?.running === false && last()!.conversation.messages.some((m) => m.kind === 'synthesis') ? last() : undefined), 'brainstorm');
    assert.deepEqual(s.conversation.messages.filter((m) => m.kind === 'brainstorm').map((m) => m.agent).sort(), ['claude', 'codex']);
    assert.ok(notices(s).some((n) => /^Без лимита, пропускают: Gemini \(сброс/.test(n)));

    // The CEO calls Gemini by name: it still runs (and fails); retrying hands the work to a colleague.
    webview.send({ type: 'send', text: '@gemini посмотри макеты', prefs: { mode: 'auto', profile: 'balanced', autonomy: 'readonly' } });
    s = await until(() => (last()?.running === false && visible(last()!).at(-1)?.agent === 'gemini' ? last() : undefined), 'mention failed');
    const mention = visible(s).at(-1)!;
    assert.equal(mention.outOfQuota, true);
    webview.send({ type: 'rerun', id: mention.id, stronger: false });
    s = await until(() => (last()?.running === false && visible(last()!).at(-1)?.id !== mention.id ? last() : undefined), 'handed over');
    const handed = visible(s).at(-1)!;
    assert.notEqual(handed.agent, 'gemini');
    assert.equal(handed.status, 'done', handed.error);
    assert.match(handed.route?.reason ?? '', /вместо Gemini/);

    // The CEO says the quota is back.
    webview.send({ type: 'resetQuota', agent: 'gemini' });
    await until(() => (last()?.agents.find((a) => a.id === 'gemini')?.limits?.exhausted === null ? last() : undefined), 'quota mark cleared');
  } finally {
    dispose();
  }
});

test('models: the CEO pins a model per agent; every run of that agent uses it', async () => {
  const { webview, last, dispose } = startHost();
  try {
    webview.send({ type: 'ready' });
    const ready = await until(() => (last()?.agents.every((a) => a.installed) ? last() : undefined), 'agents detected');
    assert.ok(ready.agents.find((a) => a.id === 'gemini')!.models.includes('gemini-4-argon-high'), 'configured models are offered');
    const prefs = { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: true, models: { gemini: 'gemini-3.8-flash-high' } };
    webview.send({ type: 'prefs', prefs });
    await until(() => (last()?.prefs.models?.gemini === 'gemini-3.8-flash-high' ? last() : undefined), 'pin echoed to the views');
    webview.send({ type: 'send', text: '@gemini критически важно: проверь архитектуру', prefs });
    const s = await until(() => (last()?.running === false && last()!.conversation.messages.some((m) => m.agent === 'gemini') ? last() : undefined), 'gemini answered');
    const answer = s.conversation.messages.find((m) => m.agent === 'gemini')!;
    assert.equal(answer.route?.tier, 'critical');
    assert.equal(answer.route?.model, 'gemini-3.8-flash-high');
  } finally {
    dispose();
  }
});

test('shared history: physical first folder, isolated profiles, no claim by an idle reader', async (t) => {
  const { symlink, rm } = await import('node:fs/promises');
  const { physical } = await import('../host/historyLock');
  const { ConversationStore } = await import('../host/store');
  const root = mkdtempSync(join(tmpdir(), 'harness-identity-'));
  const orig = vscode.mock.workspaceDir;
  const remote = vscode.env.remoteName;
  const stores: InstanceType<typeof ConversationStore>[] = [];
  t.after(async () => {
    stores.forEach(x => x.dispose());
    vscode.env.remoteName = remote;
    vscode.mock.workspaceDir = orig;
    await rm(root, { recursive: true, force: true });
  });
  const folder = join(root, 'Project');
  mkdirSync(folder);
  const alias = join(root, 'alias');
  await symlink(folder, alias, 'junction');
  const open = async (path: string, where: string, profile = 'profile') => {
    vscode.mock.workspaceDir = path;
    const store = new ConversationStore({
      globalStorageUri: { scheme: where === 'untitled' ? 'vscode-userdata' : 'file', fsPath: join(root, profile) },
      storageUri: vscode.Uri.file(join(root, where)),
      workspaceState: vscode.memento(),
    } as any, undefined, undefined, join(root, 'private'));
    stores.push(store);
    await store.ready;
    return store;
  };
  vscode.env.remoteName = undefined;
  const { newConversation } = await import('../core/orchestrator');
  // Unsupported hosts must still be able to save and read a normal workspace conversation.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let legacy: InstanceType<typeof ConversationStore>;
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    legacy = await open(folder, 'unsupported');
    assert.equal(legacy.shared, undefined);
  } finally { Object.defineProperty(process, 'platform', platform); }
  const local = Object.assign(newConversation(), { name: 'local' });
  await legacy.save(local);
  assert.equal((await legacy.load(local.id))?.id, local.id);
  if (process.platform !== 'win32' && process.platform !== 'linux') return;
  const a = await open(folder, 'single');
  const b = await open(alias + '/', 'untitled');
  assert.ok(a.shared);
  assert.equal(a.shared.dir, b.shared?.dir);
  assert.equal(physical(folder), physical(alias));
  if (process.platform === 'win32') assert.equal(physical(folder), physical(folder[0].toLowerCase() + folder.slice(1)));
  else {
    mkdirSync(join(root, 'project'));
    assert.notEqual(physical(folder), physical(join(root, 'project')));
  }
  assert.notEqual((await open(root, 'multi')).shared?.dir, a.shared.dir);
  assert.notEqual((await open(folder, 'other', 'second')).shared?.dir, a.shared.dir);
  assert.equal((await open('', 'empty')).shared, undefined);
  vscode.env.remoteName = 'ssh';
  assert.equal((await open(folder, 'remote')).shared, undefined);
  vscode.env.remoteName = undefined;
  vscode.mock.workspaceDir = folder;
  const chat = Object.assign(newConversation(), { name: 'Empty but named' });
  assert.equal(await a.use(chat, current => a.save(current)), true);
  const idle = await b.load(chat.id);
  assert.ok(idle);
  assert.equal(b.history()[0].blank, true);
  assert.equal(b.history()[0].name, chat.name);
  assert.deepEqual(b.list(), []);
  assert.equal(await a.use(chat, async current => {
    current.title = 'new in A';
    await a.save(current);
    await b.refresh();
    assert.equal(b.blocked(idle), 'busy');
    assert.equal(await b.use(idle, async () => assert.fail('two writers')), false);
    await assert.rejects(b.remove(idle.id));
    await b.save(idle);
  }), true);
  assert.equal(await b.use(idle, async latest => {
    assert.equal(latest.title, 'new in A');
    latest.title = 'then B';
    await b.save(latest);
  }), true);
  assert.equal((await a.load(chat.id))?.title, 'then B');
  assert.equal(a.list()[0].title, 'new in A');
  const changed = (await a.load(chat.id))!;
  const prepare = a.shared.prepare.bind(a.shared);
  a.shared.prepare = () => async () => { throw new Error('storage full'); };
  await a.use(changed, async latest => {
    latest.title = 'local failed save';
    await a.save(latest);
  });
  assert.equal(a.saveStatus(chat.id), 'failed');
  assert.equal((await b.load(chat.id))?.title, 'then B');
  assert.equal(b.saveStatus(chat.id), undefined);
  a.shared.prepare = prepare;
  await a.use(changed, current => a.retry(current));
  assert.equal(a.saveStatus(chat.id), undefined);
  assert.equal((await b.load(chat.id))?.title, 'local failed save');
  vscode.mock.workspaceDir = root;
  assert.equal(await a.use(changed, async () => assert.fail('new root wrote to the old project')), false);
  vscode.mock.workspaceDir = folder;

  // Closing a dirty reader must not roll back a different window's successful save.
  a.shared.prepare = () => async () => { throw new Error('storage full'); };
  await a.use(changed, async latest => {
    latest.title = 'stale local edit';
    await a.save(latest);
  });
  a.shared.prepare = prepare;
  await b.use((await b.load(chat.id))!, async latest => {
    latest.title = 'saved in B';
    await b.save(latest);
  });
  await a.finish();
  assert.equal((await b.load(chat.id))?.title, 'saved in B');

  await rm(join(root, 'profile'), { recursive: true, force: true });
  assert.equal((await (await open(folder, 'reinstall')).load(chat.id))?.title, 'saved in B');
});

test('shared migration preserves sessions, conflicting copies and deletion across imports', async (t) => {
  if (process.platform !== 'win32' && process.platform !== 'linux') return t.skip();
  const { readFile, writeFile, mkdir, rm } = await import('node:fs/promises');
  const { SharedHistory } = await import('../host/sharedHistory');
  const { newConversation } = await import('../core/orchestrator');
  const root = mkdtempSync(join(tmpdir(), 'harness-migration-'));
  const readers: InstanceType<typeof SharedHistory>[] = [];
  t.after(async () => {
    readers.forEach(x => x.dispose());
    await rm(root, { recursive: true, force: true });
  });
  const open = async (source: string, project = 'first') => {
    const h = new SharedHistory(project, 'profile', () => {}, root);
    readers.push(h);
    await h.init(join(root, source));
    return h;
  };
  const chat = { ...newConversation(), title: 'unindexed', sessions: { claude: { id: 'old' } },
    messages: [{ id: 'msg', role: 'user', parts: [{ type: 'text', text: 'saved' }], status: 'done' }] };
  const path = (source: string) => join(root, source, chat.id + '.json');
  for (const source of ['one', 'two']) {
    await mkdir(join(root, source));
    await writeFile(path(source), JSON.stringify(source === 'one' ? chat : { ...chat, title: 'other' }));
  }
  await writeFile(join(root, 'one', 'corrupt.json'), '{');
  const a = await open('one');
  assert.equal(a.problem, true);
  assert.deepEqual(await a.load(chat.id), chat);
  assert.deepEqual((await open('one', 'changed-first-root')).entries(), []);
  const b = await open('two');
  assert.equal(b.entries().length, 2);
  const conflict = b.entries().find(item => item.blocked === 'conflict')!;
  assert.equal(conflict.title, 'other');
  assert.equal(await b.use((await b.load(conflict.id))!, async () => assert.fail('conflict')), false);
  assert.equal((await open('two')).entries().length, 2);
  assert.equal(await b.remove(chat.id), true);
  assert.equal(await (await open('one')).load(chat.id), undefined);
  assert.deepEqual(JSON.parse(await readFile(path('one'), 'utf8')), chat);
  assert.equal(await a.use(chat as any, async () => assert.fail('resurrected')), false);
});

test('shared ownership: live snapshots, old callbacks, orphan process and full reconciliation', async (t) => {
  if (process.platform !== 'win32' && process.platform !== 'linux') return t.skip();
  const { writeFile, rm, unlink } = await import('node:fs/promises');
  const { SharedHistory } = await import('../host/sharedHistory');
  const { newConversation } = await import('../core/orchestrator');
  const root = mkdtempSync(join(tmpdir(), 'harness-owner-'));
  const a = new SharedHistory('cwd', 'user', () => {}, root);
  const b = new SharedHistory('cwd', 'user', () => {}, root);
  t.after(async () => { a.dispose(); b.dispose(); await rm(root, { recursive: true, force: true }); });
  await Promise.all([a.init(), b.init()]);
  const c = newConversation();
  let stale!: () => Promise<void>;
  assert.equal(await a.use(c, async current => {
    current.title = 'first';
    stale = a.prepare(current)!;
    current.title = 'real';
    await a.prepare(current)!();
    await until(() => b.entries().find(e => e.title === 'real' && e.blocked === 'busy'), 'live readonly snapshot');
    assert.equal(b.prepare(current), undefined);
    assert.equal(await b.remove(c.id), false);
  }), true);
  await until(() => b.entries().find(e => !e.blocked), 'idle unlock');
  assert.equal(await a.use(c, async () => { await assert.rejects(stale()); }), true);
  let completed = false;
  await a.use(c, async current => {
    void a.nested(current, async () => {
      await new Promise(resolve => setTimeout(resolve, 40));
      assert.equal(await b.use(current, async () => assert.fail('nested work lost its lease')), false);
      completed = true;
    });
  });
  assert.equal(completed, true);
  assert.equal((await b.load(c.id))?.title, 'real');
  const marker = join(a.dir, c.id + '.active');
  await writeFile(marker, JSON.stringify([process.pid]));
  assert.equal(await b.use(c, async () => assert.fail('orphan CLI')), false);
  await unlink(marker);
  await writeFile(join(a.dir, 'ignore.tmp'), 'unfinished');
  await writeFile(join(a.dir, 'bad.json'), 'unfinished');
  for (let i = 0; i < 101; i++) {
    const id = 'chat' + i;
    await writeFile(join(a.dir, id + '.json'), JSON.stringify({ chat: { ...c, id, updatedAt: i } }));
  }
  await Promise.all([b.refresh(), b.refresh()]);
  assert.equal(b.entries().length, 103);
  assert.equal(b.reason('bad'), 'broken');
  assert.equal((await b.load(c.id))?.title, 'real');
  assert.equal(b.entries().filter(e => e.id.startsWith('chat'))[0].id, 'chat100');
});

test('last save retries only transient sharing failures and eventually reports failure', async () => {
  const { replaceFile } = await import('../host/historyLock');
  let tries = 0;
  const fail = (code: string) => Object.assign(new Error(code), { code });
  await replaceFile('a', 'b', async () => { if (++tries < 4) throw fail('EPERM'); });
  assert.equal(tries, 4);
  tries = 0;
  await assert.rejects(replaceFile('a', 'b', async () => { tries++; throw fail('EBUSY'); }), /EBUSY/);
  assert.equal(tries, 6);
  tries = 0;
  await assert.rejects(replaceFile('a', 'b', async () => { tries++; throw fail('ENOSPC'); }), /ENOSPC/);
  assert.equal(tries, 1);
});

test('shared controller: a busy chat cannot be mutated or selected by phone, then resumes from disk', async (t) => {
  if (process.platform !== 'win32' && process.platform !== 'linux') return t.skip();
  const { Controller } = await import('../host/controller');
  const { newConversation } = await import('../core/orchestrator');
  const { writeFile, rm } = await import('node:fs/promises');
  const root = mkdtempSync(join(tmpdir(), 'harness-paired-'));
  const old = { path: vscode.mock.workspaceDir, remote: vscode.env.remoteName, settings: vscode.mock.settings };
  vscode.mock.workspaceDir = root;
  vscode.env.remoteName = undefined;
  vscode.mock.settings = {
    'harness.agents.claude.path': fakeCli('claude-stream.jsonl'),
    'harness.agents.codex.path': fakeCli('codex-stream.jsonl'),
    'harness.agents.gemini.path': fakeCli('gemini-stream.jsonl'),
    'harness.routing.classifier': 'heuristic', 'harness.language': 'en',
  };
  const chat = newConversation();
  chat.title = 'existing';
  chat.messages.push({ id: 'first', role: 'user', createdAt: 1, status: 'done', parts: [{ type: 'text', text: 'first' }] });
  const controllers: InstanceType<typeof Controller>[] = [];
  t.after(async () => {
    for (const c of controllers) { await c.shutdown(); c.dispose(); }
    vscode.mock.workspaceDir = old.path;
    vscode.mock.settings = old.settings;
    vscode.env.remoteName = old.remote;
    await rm(root, { recursive: true, force: true });
  });
  const launch = async (id: string) => {
    const context: any = {
      subscriptions: [], extensionUri: vscode.Uri.file(resolve(__dirname, '..')),
      globalStorageUri: vscode.Uri.file(join(root, 'profile')), storageUri: vscode.Uri.file(join(root, id)),
      globalState: vscode.memento(), workspaceState: vscode.memento(), secrets: vscode.secretStorage(),
    };
    await context.workspaceState.update('harness.lastConversation', chat.id);
    await context.workspaceState.update('harness.conversations', [{ id: chat.id, title: chat.title, updatedAt: 1 }]);
    const ctrl = new Controller(context, vscode.window.createOutputChannel() as any, join(root, 'private'));
    controllers.push(ctrl);
    await ctrl.init();
    const web = vscode.fakeWebview();
    ctrl.attach(web as any);
    await web.send({ type: 'ready' });
    const state = () => web.posted.filter(m => m.type === 'state').at(-1)?.state as ViewState;
    await until(() => state()?.conversation.id === chat.id, 'idle last chat');
    return { ctrl, web, state };
  };
  mkdirSync(join(root, 'A', 'conversations'), { recursive: true });
  await writeFile(join(root, 'A', 'conversations', chat.id + '.json'), JSON.stringify(chat));
  const a = await launch('A');
  const b = await launch('B');
  const store = a.ctrl['store'];
  assert.ok(store.shared);
  const request = { type: 'historyAction', project: b.state().historyProject!, id: chat.id, action: 'pin' } as const;
  await b.ctrl['telegram']['host'].post(request);
  assert.equal((await store.load(chat.id))?.pinned, undefined);
  await b.web.send({ ...request, project: 'wrong-project' });
  assert.equal((await store.load(chat.id))?.pinned, undefined);
  await b.web.send(request);
  await until(() => a.state().conversation.pinned && b.state().history[0]?.pinned, 'pin visible on both surfaces');
  const run = { type: 'send', text: '@claude continue', prefs: b.state().prefs };
  let warnings = 0;
  b.ctrl['telegram'].historyBusy = async () => { warnings++; };
  await store.use((await store.load(chat.id))!, async current => {
    current.messages.push({ ...current.messages[0], role: 'agent', agent: 'claude', id: 'busy', status: 'streaming' });
    await store.save(current);
    await until(() => b.state().historyBlock === 'busy' && b.state().conversation.messages.length === 2, 'B receives the latest checkpoint');
    assert.equal(b.state().conversation.messages[1].status, 'streaming');
    await b.web.send(run);
    await until(() => b.web.posted.some(m => m.type === 'historyRejected' && m.text === run.text), 'draft restored');
    await b.web.send({ type: 'stop' });
    await b.web.send({ ...request, action: 'archive' });
    assert.equal((await b.ctrl['store'].load(chat.id))?.archived, undefined);
    await b.web.send({ ...request, action: 'delete' });
    await b.web.send({ type: 'ready' });
    assert.equal(b.state().conversation.id, chat.id);
    assert.equal(b.state().conversation.messages.length, 2);
    await b.web.send({ type: 'newChat' });
    await until(() => b.state().conversation.id !== chat.id, 'leave preview');
    const other = b.state().conversation.id;
    await b.ctrl['telegram']['host'].post({ type: 'openChat', id: chat.id });
    assert.equal(warnings, 1);
    // A stale phone callback cannot select a chat that only another workspace has saved.
    const foreign = Object.assign(newConversation(), { name: 'other workspace' });
    await store.use(foreign, conv => store.save(conv, false));
    await b.ctrl['telegram']['host'].post({ type: 'openChat', id: foreign.id });
    assert.equal(warnings, 2);
    await b.web.send({ type: 'ready' });
    assert.equal(b.state().conversation.id, other);
    await b.web.send({ type: 'openChat', id: chat.id });
    await until(() => b.state().conversation.id === chat.id, 'reopen preview');
    current.messages[1].status = 'done';
    current.title = 'saved by A';
    await store.save(current);
  });
  await until(() => !b.state().historyBlock && b.state().conversation.title === 'saved by A', 'idle after last write');
  await b.web.send(run);
  await until(() => !b.state().running && b.state().conversation.messages.length >= 4, 'B answered');
  await until(() => a.state().conversation.messages.length >= 4 && !a.state().historyBlock, 'idle A follows B');
  assert.equal(a.state().conversation.messages[1].id, 'busy');
  assert.equal(a.state().conversation.messages.filter(m => m.role === 'user').length, 2);
});

test('history actions: partition before paging, preserve activity and phone order on legacy storage', async t => {
  const { ConversationStore } = await import('../host/store');
  const { newConversation } = await import('../core/orchestrator');
  const { rm } = await import('node:fs/promises');
  const root = mkdtempSync(join(tmpdir(), 'harness-pages-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context: any = { storageUri: vscode.Uri.file(root), workspaceState: vscode.memento() };
  const store = new ConversationStore(context);
  const oldest = newConversation();
  oldest.name = 'first';
  oldest.updatedAt = 1;
  await store.save(oldest);
  const entries = store.list();
  for (let i = 2; i <= 304; i++) {
    entries.unshift({ id: 'c' + i, title: 'Row', updatedAt: i, pinned: i <= 102, archived: i > 203 });
  }
  await context.workspaceState.update('harness.conversations', entries);
  const limits = { pinned: 1, recent: 1, archived: 1 };
  const first = store.page(limits);
  assert.ok(first.morePinned && first.moreHistory && first.moreArchived);
  assert.equal(first.history.length, 300);
  assert.equal(first.history[0].id, 'c102');
  assert.equal(first.history[100].id, 'c203');
  assert.equal(first.history[200].id, 'c304');
  assert.equal(store.page({ ...limits, recent: 2 }).history.filter(e => !e.archived).at(-1)?.id, oldest.id);
  const phone = store.list();
  oldest.pinned = true;
  await store.save(oldest, false, 'detached');
  oldest.archived = true;
  await store.save(oldest, false, 'detached');
  const reloaded = new ConversationStore(context);
  const reopened = await reloaded.load(oldest.id);
  assert.ok(reopened?.archived && reopened.pinned);
  assert.equal(reopened.updatedAt, 1);
  assert.deepEqual(reloaded.list(), phone);
  const all = reloaded.page({ pinned: 2, recent: 2, archived: 2 });
  assert.equal(all.history.length, 304);
  assert.equal(new Set(all.history.map(r => r.id)).size, 304);
  assert.equal(all.history.at(-1)?.id, oldest.id);
});

test('history actions: live writes, unopened rows, stale prompts, delete failures and phone isolation', async t => {
  if (process.platform !== 'win32' && process.platform !== 'linux') return t.skip();
  const { ConversationStore } = await import('../host/store');
  const { manageHistory } = await import('../host/historyActions');
  const { newConversation } = await import('../core/orchestrator');
  const { rm } = await import('node:fs/promises');
  const root = mkdtempSync(join(tmpdir(), 'harness-actions-'));
  const old = { path: vscode.mock.workspaceDir, remote: vscode.env.remoteName, ask: vscode.window.showInputBox };
  vscode.mock.workspaceDir = root;
  vscode.env.remoteName = undefined;
  const open = (who: string) => new ConversationStore({
    globalStorageUri: vscode.Uri.file(join(root, 'profile')), storageUri: vscode.Uri.file(join(root, who)),
    workspaceState: vscode.memento(),
  } as any, undefined, undefined, join(root, 'private'));
  const a = open('A'), b = open('B');
  t.after(async () => {
    a.dispose(); b.dispose();
    vscode.mock.workspaceDir = old.path;
    vscode.env.remoteName = old.remote;
    vscode.window.showInputBox = old.ask;
    vscode.mock.confirmNextWarning = false;
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([a.ready, b.ready]);
  const chat = newConversation();
  chat.title = 'old title';
  chat.updatedAt = 14;
  chat.messages.push({ id: 'm', role: 'user', createdAt: 1, status: 'done', parts: [] });
  const { id } = chat;
  const unchanged = newConversation();
  unchanged.name = 'last open';
  await a.use(unchanged, x => a.save(x));
  await a.use(chat, x => a.save(x, false));
  const phone = a.list();
  let live: typeof chat | undefined;
  let deleted = 0;
  const act = (store: InstanceType<typeof ConversationStore>, action: Parameters<typeof manageHistory>[1]['action'], project = store.project) =>
    manageHistory(store, { type: 'historyAction', project, id, action }, {
      current: () => live, replace: current => { live = current; },
      deleted: () => { deleted++; }, closed: () => false,
    });
  const read = async () => (await b.load(id))!;
  assert.equal((await read()).pinned, undefined);
  const warnings = vscode.mock.warnings.length;
  await act(b, 'archive', a.project);
  assert.equal(vscode.mock.warnings.length, warnings + 1);
  assert.equal((await read()).archived, undefined);
  // A failed edit of a closed row cannot shadow the next reply saved by another window.
  const prepare = b.shared!.prepare.bind(b.shared!);
  b.shared!.prepare = () => async () => { throw new Error('ENOSPC'); };
  await act(b, 'pin');
  assert.equal(vscode.mock.warnings.length, warnings + 2);
  assert.equal(vscode.mock.warnings.at(-1), (await import('../i18n')).t().header.historyFailed);
  assert.equal(b.saveStatus(id), undefined);
  await a.use(chat, async current => {
    current.messages[0].parts.push({ type: 'text', text: 'newer' });
    await a.save(current, false);
  });
  const latest = await read();
  assert.deepEqual(latest.messages[0].parts, [{ type: 'text', text: 'newer' }]);
  assert.equal(latest.pinned, undefined);
  // An open chat can retry its write, without subscribing this workspace's phone to a foreign row.
  live = latest;
  await act(b, 'pin');
  live = undefined;
  assert.equal(b.saveStatus(id), 'failed');
  assert.equal((await a.load(id))?.pinned, undefined);
  b.shared!.prepare = prepare;
  const dirty = (await b.load(id))!;
  await b.use(dirty, latest => b.retry(latest));
  assert.equal(b.saveStatus(id), undefined);
  assert.deepEqual(b.list(), []);
  assert.equal(b.lastId(), undefined);
  await until(() => a.history().find(e => e.id === id)?.pinned, 'other window sees pin');
  assert.equal(a.page({ pinned: 1, recent: 1, archived: 1 }).history[0].id, id);
  await a.use(chat, async current => {
    live = current;
    assert.equal(current.pinned, true);
    current.messages.push({ ...current.messages[0], id: 'answer', status: 'streaming' });
    await act(a, 'archive');
    assert.equal(current.archived, true);
    assert.equal((await read()).messages[1].id, 'answer');
    current.messages[1].status = 'done';
    await a.save(current, false);
    live = undefined;
  });
  assert.deepEqual(a.list(), phone);
  assert.equal(a.lastId(), unchanged.id);
  const after = await read();
  assert.ok(after.archived && after.pinned);
  assert.equal(after.messages[1].status, 'done');
  assert.equal(after.updatedAt, 14);
  await act(b, 'unarchive');
  assert.ok((await read()).pinned);
  await act(a, 'unpin');
  assert.equal((await read()).pinned, false);
  assert.equal((await read()).archived, false);

  vscode.window.showInputBox = async () => 'first rename';
  await act(a, 'rename');
  assert.equal(a.lastId(), unchanged.id);
  assert.equal(a.list().find(row => row.id === id)?.title, 'old title');
  assert.equal((await read()).name, 'first rename');
  for (const answer of [undefined, '   ', '  renamed  ']) {
    vscode.window.showInputBox = async () => answer;
    await act(b, 'rename');
    assert.equal((await read()).name, answer?.trim() || 'first rename');
  }
  let release!: () => void;
  let writer!: Promise<boolean>;
  vscode.window.showInputBox = async () => {
    await new Promise<void>(resolve => {
      writer = a.use(chat, async current => {
        current.title = 'new title';
        await a.save(current, false);
        await new Promise<void>(unlock => { release = unlock; resolve(); });
      });
    });
    return 'lost race';
  };
  try { await act(b, 'rename'); } finally { release(); await writer; }
  assert.equal((await read()).name, 'renamed');
  vscode.window.showInputBox = async () => { vscode.mock.workspaceDir = join(root, 'other'); return 'wrong root'; };
  try { await act(b, 'rename'); } finally { vscode.mock.workspaceDir = root; }
  assert.equal((await read()).name, 'renamed');
  await act(b, 'delete');
  assert.ok(vscode.mock.warnings.at(-1)?.includes('renamed'));
  assert.equal(deleted, 0);
  // Another window can rename the chat while the confirmation still shows its previous name.
  const warn = vscode.window.showWarningMessage;
  vscode.window.showWarningMessage = async (message, options, button) => {
    if (!options?.modal) return warn(message);
    assert.ok(message.includes('renamed'));
    vscode.window.showInputBox = async () => 'changed during confirmation';
    await act(a, 'rename');
    return button;
  };
  try { await act(b, 'delete'); } finally { vscode.window.showWarningMessage = warn; }
  assert.equal(deleted, 0);
  assert.equal((await read()).name, 'changed during confirmation');
  // Force the actual write path to fail after the user confirms deletion.
  const remove = b.shared!.remove;
  let attempts = 0;
  b.shared!.remove = async () => { attempts++; throw new Error('ENOSPC'); };
  vscode.mock.confirmNextWarning = true;
  await act(b, 'delete');
  assert.equal(deleted, 0);
  b.shared!.remove = remove;
  assert.equal(attempts, 1);
  assert.ok(await read());
  vscode.window.showInputBox = async () => {
    vscode.mock.confirmNextWarning = true;
    await act(a, 'delete');
    return 'too late';
  };
  await act(b, 'rename');
  assert.equal(deleted, 1);
  assert.equal(await read(), undefined);
  assert.equal(await a.load(id), undefined);
});

test('history search: only public sources, literal punctuation, a single count per message or card', async () => {
  const { searchConversation } = await import('../core/historySearch');
  const { newConversation } = await import('../core/orchestrator');
  const text = (text: string) => ({ type: 'text', text });
  const card = {
    id: 'card', status: 'answered', questions: [
      { id: 'q', header: '茶點', prompt: '飲料嗎', options: [{ id: 'privateOption', label: '果汁', description: '柳橙' }] },
      { id: 's', secret: true, prompt: 'privatePrompt', options: [{ id: 's1', label: 'privateLabel' }] },
    ], answers: { q: { options: ['privateOption'], text: '再加一份水果' }, s: { text: 'privateAnswer' } },
  };
  const chat = Object.assign(newConversation(), {
    name: '果汁配方', title: '原標題果汁', sessions: { claude: 'privateSession' },
    draft: 'privateDraft', followups: [{ text: 'privateUnread' }, { posted: 'u', text: '已送入' }],
    messages: [
      { id: 'u', role: 'user', steered: ['claude', 'codex'], parts: [text('已送入，喝完紅茶再喝果汁')] },
      { id: 'a', role: 'agent', questions: [card], prompt: 'privateInstruction', suggestion: 'privateNext',
        parts: [text('第一段'), { type: 'tool', detail: 'privateArgs' }, text('GETVALUE() 和 a.b[0] 果汁果汁'), text('末段原文')] },
      { id: 'b', role: 'agent', incoming: [card], parts: [text('aXb0\n<!-- next: privateTrailer -->')] },
      { id: 'p', role: 'agent', kind: 'plan', parts: [text('公開計畫\n```team-plan\nprivatePlan'), text('privateRest')] },
      { id: 'md', role: 'agent', parts: [text('已經**合進** `nai` 的 [清單](https://example.org)裡。')] },
      { id: 'code', role: 'agent', parts: [text('```text\n保留 **原碼** 不合併\n```')] },
      { id: 'sys', role: 'system', parts: [text('系統公告')], attachments: ['privateBody'] },
    ],
  });
  const find = (q: string) => searchConversation(chat, q);
  for (const q of ['配方', '原標題', '茶點', '飲料嗎', '柳橙', '已送入', '系統公告', '公開計畫', '紅茶再喝']) {
    assert.equal(find(q).length, 1, q);
  }
  assert.deepEqual(find('果汁').map(h => h.card ?? h.message), [undefined, 'u', 'a', 'card']);
  assert.equal(find('再加一份')[0].card, 'card');
  assert.equal(find('getvalue()')[0].match, 'GETVALUE()');
  assert.deepEqual(find('a.b[0]').map(h => h.part), [2]);
  assert.equal(find('末段原文')[0].part, 3);
  const inline = find('合進 NAI 的')[0];
  assert.deepEqual([inline.before, inline.match, inline.after], ['已經', '合進 nai 的', ' 清單裡。']);
  assert.equal(find('nai 的 清單裡').length, 1);
  assert.equal(find('**合進** `nai`').length, 1);
  assert.equal(find('保留 原碼').length, 0);
  assert.equal(find('保留 **原碼**').length, 1);
  assert.deepEqual(find('第一段GETVALUE'), []);
  assert.deepEqual(find('private'), []);
  for (const q of ['aX', '公開計畫', '飲料', '系統']) assert.doesNotMatch(JSON.stringify(find(q)), /private/);
  card.status = 'sending';
  assert.deepEqual(find('再加一份'), []);
});

test('history search: full saved list, bounded batches, cancellation, project and view isolation', async t => {
  const { ConversationStore } = await import('../host/store');
  const { HistorySearch } = await import('../host/historySearch');
  const { newConversation } = await import('../core/orchestrator');
  const { rm, writeFile, mkdir } = await import('node:fs/promises');
  const root = mkdtempSync(join(tmpdir(), 'harness-search-'));
  const context: any = { storageUri: vscode.Uri.file(root), workspaceState: vscode.memento() };
  const store = new ConversationStore(context);
  const search = new HistorySearch(store);
  const view = vscode.fakeWebview() as any, other = vscode.fakeWebview() as any;
  const initial = vscode.mock.workspaceDir;
  t.after(async () => {
    vscode.mock.workspaceDir = initial;
    search.dispose(); store.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const dir = join(root, 'conversations');
  await mkdir(dir);
  const entries = Array.from({ length: 108 }, (_, i) => ({
    id: 'item' + i, title: 'old ' + i, updatedAt: 200 - i, pinned: i === 3, archived: i === 107,
  }));
  await context.workspaceState.update('harness.conversations', entries);
  for (const [i, entry] of entries.entries()) {
    const chat = { ...newConversation(), ...entry, messages: [{ id: 'm', role: 'user', parts: [{ type: 'text',
      text: i >= 106 ? 'x'.repeat(150000) + 'Keyword' : 'unchanged' }] }] };
    await writeFile(join(dir, entry.id + '.json'), i === 4 ? '{' : JSON.stringify(chat));
  }
  const query = { type: 'searchHistory', project: store.project, request: 'active', query: 'keyword' } as const;
  const now = performance.now();
  let first = 0;
  const post = view.postMessage;
  view.postMessage = (m: unknown) => {
    if (!first) first = performance.now() - now;
    return post(m);
  };
  await search.start(view, query);
  const frames = view.posted;
  assert.ok(frames.length > 1 && !frames[0].done && frames.at(-1).done && frames.at(-1).partial);
  const results = frames.flatMap((m: any) => m.rows);
  assert.deepEqual(results.map((r: any) => r.id), ['item106', 'item107']);
  assert.ok(results[1].archived && JSON.stringify(results).length < 900);
  assert.equal(store.lastId(), undefined);
  console.log('Search first batch and full list (ms)', Math.round(first), Math.round(performance.now() - now));
  const oldRead = store.readSaved.bind(store);
  let release!: () => void, entered!: () => void;
  const pausing = new Promise<void>(resolve => { entered = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  store.readSaved = async id => { entered(); await hold; return oldRead(id); };
  const late = search.start(other, { ...query, request: 'late' });
  await pausing;
  store.readSaved = oldRead;
  await search.start(other, { ...query, query: 'old', request: 'current' });
  release();
  await late;
  assert.ok(other.posted.length && other.posted.every((m: any) => m.request === 'current'));
  assert.ok(other.posted.every((m: any) => m.rows.length <= 12));
  const hit = { ...query, type: 'openHistoryHit', id: results[0].id, hit: results[0].hits[0] } as const;
  const owner = {};
  let opens = 0;
  const reveal = async () => { opens++; return owner; };
  await search.open(other, hit, () => undefined, reveal);
  store.readSaved = async () => { throw new Error('Foreign clicks must not read the project'); };
  await search.open(view, { ...hit, project: 'foreign' }, () => undefined, reveal);
  store.readSaved = oldRead;
  await search.open(view, hit, newConversation, reveal);
  assert.equal(opens, 0);
  await search.open(view, hit, () => undefined, reveal);
  assert.equal(opens, 1);
  const target = search.target(owner, hit.id)!;
  assert.equal(target.hit.message, 'm');
  search.located(owner, target.token);
  assert.equal(search.target(owner, hit.id), undefined);
  for (const action of ['close', 'clear', 'workspace']) {
    const before = frames.length;
    let resume!: () => void, started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    store.readSaved = async id => { started(); await gate; return oldRead(id); };
    const active = search.start(view, query);
    await reading;
    if (action === 'close') search.close(view);
    if (action === 'clear') await search.start(view, { ...query, query: '' });
    if (action === 'workspace') vscode.mock.workspaceDir = root;
    resume();
    await active;
    assert.equal(frames.length, before, action);
  }
});

test('history search: replace only affected saved results, invalidate stale clicks and deleted records', async t => {
  if (process.platform !== 'win32' && process.platform !== 'linux') return t.skip();
  const { HistorySearch } = await import('../host/historySearch');
  const { ConversationStore } = await import('../host/store');
  const { newConversation } = await import('../core/orchestrator');
  const { rm } = await import('node:fs/promises');
  const root = mkdtempSync(join(tmpdir(), 'harness-search-two-'));
  const old = { path: vscode.mock.workspaceDir, remote: vscode.env.remoteName };
  vscode.mock.workspaceDir = root;
  vscode.env.remoteName = undefined;
  const open = (who: string) => new ConversationStore({
    globalStorageUri: vscode.Uri.file(join(root, 'profile')), storageUri: vscode.Uri.file(join(root, who)),
    workspaceState: vscode.memento(),
  } as any, undefined, undefined, join(root, 'private'));
  const a = open('A'), b = open('B');
  const view = vscode.fakeWebview() as any;
  const search = new HistorySearch(b);
  t.after(async () => {
    search.dispose(); a.dispose(); b.dispose();
    vscode.mock.workspaceDir = old.path;
    vscode.env.remoteName = old.remote;
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([a.ready, b.ready]);
  const chat = newConversation(), stable = newConversation();
  chat.name = 'Alpha';
  stable.name = 'Alpha stable';
  await a.use(stable, current => a.save(current));
  await a.use(chat, current => a.save(current));
  await b.refresh();
  const q = { type: 'searchHistory', query: 'Alpha', project: b.project, request: '1' } as const;
  await search.start(view, q);
  const row = view.posted.at(-1).rows.find((r: any) => r.id === chat.id);
  const hit = { ...q, type: 'openHistoryHit', id: chat.id, hit: row.hits[0] } as const;
  const read = b.readSaved.bind(b);
  const reads: string[] = [];
  b.readSaved = async id => { reads.push(id); return read(id); };
  await a.use(chat, async current => { current.name = 'Alpha new'; current.archived = true; await a.save(current); });
  await b.refresh();
  await until(() => view.posted.some((p: any) => p.rows.some((r: any) => r.name === 'Alpha new' && r.archived)), 'update');
  assert.ok(!reads.includes(stable.id));
  let opens = 0;
  const reveal = async () => { opens++; return {}; };
  await search.open(view, hit, () => undefined, reveal);
  assert.equal(opens, 0);
  const updated = view.posted.flatMap((p: any) => p.rows).find((r: any) => r.name === 'Alpha new');
  const title = { ...hit, hit: updated.hits[0] };
  const owner = {};
  await search.open(view, title, () => undefined, async () => owner);
  assert.equal(view.posted.at(-1).type, 'historyOpened');
  assert.equal(search.target(owner, chat.id), undefined);
  await search.start(view, q);
  await a.remove(chat.id);
  await b.refresh();
  await until(() => view.posted.some((p: any) => p.type === 'historyResults' && p.removed.includes(chat.id)), 'delete');
  await search.open(view, { ...hit, hit: updated.hits[0] }, () => undefined, reveal);
  assert.equal(opens, 0);
  assert.equal(await a.load(chat.id), undefined);

  // Search only the saved copy, but opening the result must preserve a newer, unsaved reply.
  const prepare = b.shared!.prepare.bind(b.shared);
  b.shared!.prepare = () => async () => { throw new Error('storage full'); };
  await b.use(stable, async current => {
    current.title = 'new unsaved reply';
    await b.save(current);
  });
  b.shared!.prepare = prepare;
  assert.equal(b.saveStatus(stable.id), 'failed');
  const fresh = vscode.fakeWebview() as any;
  await search.start(fresh, q);
  const entry = fresh.posted.flatMap((p: any) => p.rows).find((r: any) => r.id === stable.id);
  assert.notEqual(entry.title, 'new unsaved reply');
  let opened: string | undefined;
  await search.open(fresh, { ...hit, id: stable.id, hit: entry.hits[0] }, () => undefined, async current => {
    opened = current.title;
    return owner;
  });
  assert.equal(opened, 'new unsaved reply');
  assert.deepEqual(b.page({ pinned: 1, recent: 1, archived: 1 }).historyUnsaved, [stable.id]);
});
