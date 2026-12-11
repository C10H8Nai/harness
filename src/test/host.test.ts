// Extension host end-to-end: activation → webview → chat flows, with `vscode` mocked and
// fake CLIs replaying recorded streams (no quota spent).
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('native commands: the slash menu lists each CLI, a command reaches only this chat\'s session, unlisted ones are not sent (P01S16C01)', async () => {
  // Stand-ins that log each call (arguments, then Claude's whole prompt on one line or Codex's last line) and keep
  // per-run session ids. Listing commands isn't logged. With "no-greet" in the folder, Claude no longer lists /greet.
  const dir = mkdtempSync(join(tmpdir(), 'harness-native-'));
  const claude = join(dir, 'claude');
  const codex = join(dir, 'codex');
  const log = join(dir, 'calls.log');
  const commands = (greet: boolean) =>
    JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        response: {
          commands: [
            { name: 'compact', description: 'Free up context', argumentHint: '<optional custom summarization instructions>', builtin: true },
            { name: 'clear', description: 'Start over', builtin: true },
            { name: 'model', description: 'Set the model', builtin: true },
            ...(greet ? [{ name: 'greet', description: 'Greets (project)', argumentHint: '<name>' }] : []),
          ],
        },
      },
    });
  writeFileSync(
    claude,
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "9.9.9-fake"; exit 0; fi',
      'case "$1 $2" in "-p /usage") exit 0 ;; esac',
      'input=$(cat)',
      'first=$(printf "%s" "$input" | head -n 1)',
      'case "$input" in *\'"subtype":"initialize"\'*)',
      `  if [ -f "${dir}/no-greet" ]; then echo '${commands(false)}'; else echo '${commands(true)}'; fi`,
      '  exit 0 ;; esac',
      `printf 'claude %s\\t%s\\n' "$*" "$(printf '%s' "$input" | tr '\\n' '|')" >> "${log}"`,
      'resume=""; prev=""; for a in "$@"; do [ "$prev" = "--resume" ] && resume="$a"; prev="$a"; done',
      `if [ -z "$resume" ]; then n=$(cat "${dir}/claude-n" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${dir}/claude-n"; sid="claude-s$n"; else sid="$resume"; fi`,
      'case "$first" in /compact*)',
      `  echo '{"type":"system","subtype":"status","status":null,"compact_result":"success","session_id":"'$sid'"}'`,
      `  echo '{"type":"system","subtype":"compact_boundary","session_id":"'$sid'","compact_metadata":{"pre_tokens":61629,"post_tokens":27283}}'`,
      `  echo '{"type":"result","subtype":"success","is_error":false,"num_turns":0,"result":"","session_id":"'$sid'"}' ;;`,
      '*)',
      `  echo '{"type":"system","subtype":"init","session_id":"'$sid'"}'`,
      `  echo '{"type":"result","subtype":"success","is_error":false,"result":"OK '$sid'","session_id":"'$sid'"}' ;;`,
      'esac',
      '',
    ].join('\n'),
  );
  writeFileSync(
    codex,
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "9.9.9-fake"; exit 0; fi',
      'if [ "$1" = "app-server" ]; then',
      '  while IFS= read -r line; do',
      '    case "$line" in',
      '      *\'"account/rateLimits/read"\'*) exit 0 ;;',
      `      *'"skills/list"'*) echo '{"id":2,"result":{"data":[{"cwd":"p","errors":[],"skills":[{"name":"agents-echo","description":"Echo","enabled":true},{"name":"off","description":"x","enabled":false}]}]}}' ;;`,
      '      *\'"thread/compact/start"\'*)',
      `        tid=$(printf '%s' "$line" | sed 's/.*"threadId":"\\([^"]*\\)".*/\\1/')`,
      `        printf 'codex compact\\t%s\\n' "$tid" >> "${log}"`,
      `        echo '{"id":3,"result":{}}'`,
      `        echo '{"method":"item/completed","params":{"threadId":"'$tid'","item":{"type":"contextCompaction","id":"i1"}}}'`,
      `        echo '{"method":"turn/completed","params":{"threadId":"'$tid'","turn":{"id":"t1","status":"completed","error":null}}}' ;;`,
      '    esac',
      '  done',
      '  exit 0',
      'fi',
      'input=$(cat)',
      `printf 'codex %s\\t%s\\n' "$*" "$(printf '%s' "$input" | tail -n 1)" >> "${log}"`,
      `if [ "$2" = "resume" ]; then tid="$3"; else n=$(cat "${dir}/codex-n" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${dir}/codex-n"; tid="codex-t$n"; fi`,
      `echo '{"type":"thread.started","thread_id":"'$tid'"}'`,
      `echo '{"type":"item.completed","item":{"id":"m","type":"agent_message","text":"OK '$tid'"}}'`,
      `echo '{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1}}'`,
      '',
    ].join('\n'),
  );
  chmodSync(claude, 0o755);
  chmodSync(codex, 0o755);
  writeFileSync(log, '');
  const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);

  const { webview, last, dispose } = startHost({ 'harness.agents.claude.path': claude, 'harness.agents.codex.path': codex, 'harness.language': 'en' });
  try {
    const prefs = { mode: 'auto', profile: 'balanced', autonomy: 'auto', autopilot: false };
    /** What the composer posts for `@agent /name args` in the open chat. */
    const command = (agent: string, name: string, args = '', p = prefs) =>
      webview.send({ type: 'nativeCommand', text: `@${agent} /${name}${args ? ' ' + args : ''}`, agent, name, args, prefs: p, chat: last()!.conversation.id });
    webview.send({ type: 'ready' });
    await until(() => last()?.agents.find((a) => a.id === 'codex')?.installed, 'agents detected');
    assert.deepEqual(last()!.agents.filter((a) => a.commands).map((a) => a.id), ['claude', 'codex']);

    // The menu: each member's own list.
    webview.send({ type: 'listCommands', agent: 'claude' });
    webview.send({ type: 'listCommands', agent: 'codex' });
    const lists = await until(() => {
      const got = webview.posted.filter((m) => m.type === 'commands');
      return got.length >= 2 ? got : undefined;
    }, 'command lists');
    const names = (agent: string) => lists.find((m) => m.agent === agent).commands.map((c: any) => `${c.name}:${c.kind}`);
    assert.deepEqual(names('claude'), ['compact:compact', 'clear:reset', 'model:builtin', 'greet:prompt']);
    assert.deepEqual(names('codex'), ['compact:compact', 'agents-echo:prompt']);

    const settle = (n: number) => until(() => !last()!.running && last()!.conversation.messages.filter((m) => m.role === 'agent').length === n && last(), `${n} answers`);

    // Chat A and chat B each start their own session with both members.
    webview.send({ type: 'send', text: '@claude @codex hello A', prefs });
    await settle(2);
    const a = last()!.conversation;
    // Saving waits a moment after a run; a new chat before that would leave A unsaved.
    await until(() => last()!.history.some((h) => h.id === a.id), 'chat A saved');
    webview.send({ type: 'newChat' });
    await until(() => last()!.conversation.id !== a.id, 'chat B open');
    webview.send({ type: 'send', text: '@claude @codex hello B', prefs });
    await settle(2);
    const b = last()!.conversation;
    assert.notEqual(a.sessions.claude!.id, b.sessions.claude!.id);
    assert.notEqual(a.sessions.codex!.id, b.sessions.codex!.id);

    // Compact in A only: each CLI gets its own command for A's session, Claude with the CEO's instructions.
    webview.send({ type: 'openChat', id: a.id });
    await until(() => last()!.conversation.id === a.id, 'chat A open');
    const before = calls().length;
    command('claude', 'compact', 'keep the to-dos');
    await settle(3);
    command('codex', 'compact');
    await settle(4);
    const compacted = calls().slice(before);
    assert.equal(compacted.length, 2, compacted.join('\n'));
    assert.match(compacted[0], new RegExp(`^claude .*--resume ${a.sessions.claude!.id}\\b.*\\t/compact keep the to-dos$`));
    assert.equal(compacted[1], `codex compact\t${a.sessions.codex!.id}`);
    const replies = last()!.conversation.messages.filter((m) => m.command?.startsWith('/compact'));
    assert.deepEqual(replies.map((m) => [m.agent, m.status, m.parts.map((p: any) => p.text).join('')]), [
      ['claude', 'done', 'Context compacted: 61.6k → 27.3k tokens.'],
      ['codex', 'done', 'Context compacted.'],
    ]);

    // A's next message carries on in the same sessions.
    webview.send({ type: 'send', text: '@claude @codex next in A', prefs });
    await settle(6);
    const next = calls().slice(before + 2);
    assert.match(next.find((l) => l.startsWith('claude '))!, new RegExp(`--resume ${a.sessions.claude!.id}\\b`));
    assert.match(next.find((l) => l.startsWith('codex '))!, new RegExp(`exec resume ${a.sessions.codex!.id}\\b`));
    assert.equal(last()!.conversation.sessions.claude!.id, a.sessions.claude!.id);

    // Unlisted, reset and terminal-only commands, and Codex's compact with text after it, are refused in place.
    const quiet = calls().length;
    command('claude', 'nope');
    command('claude', 'clear');
    command('claude', 'model');
    command('codex', 'status');
    command('codex', 'compact', 'keep the to-dos');
    await settle(11);
    const refused = last()!.conversation.messages.filter((m) => m.role === 'agent').slice(-5);
    assert.deepEqual(refused.map((m) => m.status), ['error', 'error', 'error', 'error', 'error']);
    assert.match(refused[0].error!, /Claude has no \/nope here, so nothing was sent/);
    assert.match(refused[1].error!, /would start the chat over/);
    assert.match(refused[2].error!, /isn’t run from the panel yet/);
    assert.match(refused[3].error!, /Codex has no \/status here/);
    assert.match(refused[4].error!, /Codex’s \/compact takes nothing after it/);
    assert.equal(calls().length, quiet, 'nothing reached a CLI');

    // A refused command's reply can't be rerun or reviewed: that would send it to the model as a prompt.
    webview.send({ type: 'rerun', id: refused[0].id, stronger: false });
    webview.send({ type: 'review', id: refused[0].id });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(last()!.conversation.messages.filter((m) => m.role === 'agent').length, 11);
    assert.equal(calls().length, quiet);

    // A command removed after the menu opened is checked again when sent, and not sent.
    writeFileSync(join(dir, 'no-greet'), '');
    command('claude', 'greet', 'world');
    await settle(12);
    assert.match(last()!.conversation.messages.at(-1)!.error!, /Claude has no \/greet here/);
    assert.equal(calls().length, quiet);
    rmSync(join(dir, 'no-greet'));

    // A custom command and a skill in a read-only chat: sent as typed, with the read-only permissions.
    const ro = { ...prefs, autonomy: 'readonly' };
    command('claude', 'greet', 'world', ro);
    await settle(13);
    command('codex', 'agents-echo', '', ro);
    await settle(14);
    const [greet, skill] = calls().slice(quiet);
    assert.match(greet, /--permission-mode dontAsk --allowedTools Read/);
    assert.match(greet, /\t\/greet world$/, 'no read-only hint appended to the arguments');
    assert.match(skill, /sandbox_mode="read-only"/);
    assert.match(skill, /\t\$agents-echo$/);

    // B was never compacted, and a chat with no sessions can't be.
    assert.ok(!calls().some((l) => l.includes(b.sessions.claude!.id) || l.includes(b.sessions.codex!.id)));
    webview.send({ type: 'newChat' });
    await until(() => last()!.conversation.id !== a.id && !last()!.conversation.messages.length, 'chat C open');
    command('claude', 'compact');
    await settle(1);
    assert.match(last()!.conversation.messages[1].error!, /Claude has no session in this chat yet/);
    assert.equal(calls().length, quiet + 2);
  } finally {
    dispose();
  }
});
