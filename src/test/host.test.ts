// Extension host end-to-end: activation → webview → chat flows, with `vscode` mocked and
// fake CLIs replaying recorded streams (no quota spent).
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import test from 'node:test';
import { fakeCli, fakeCliSeq, fakeReplyCli } from './helpers';
import type { ViewState } from '../core/types';
import { CodexAdapter } from '../core/agents/codex';
import { activate } from '../extension';
import { BRIDGE_BRANDS } from '../host/cliBridges';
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

test('custom members: the entry that got in runs; answers about a member removed or replaced meanwhile are dropped (P01S10C02)', async () => {
  const ping = readFileSync(resolve(__dirname, '../src/test/fixtures/opencode-ping.jsonl'), 'utf8').trim().split(/\r?\n/);
  // Each stand-in OpenCode lists its own model; once `slow` is in its folder, all but --version answer after a pause.
  const cli = (model: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-oc-'));
    const bin = join(dir, 'oc');
    writeFileSync(
      bin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const wait = args[0] !== '--version' && fs.existsSync(${JSON.stringify(join(dir, 'slow'))}) ? 1500 : 0;
process.stdin.resume();
process.stdin.on('end', () => setTimeout(() => {
  if (args[0] === '--version') console.log('2.4.5');
  else if (args[0] === 'models') console.log(${JSON.stringify(model)});
  else if (args[0] === 'debug') console.log(JSON.stringify([{ id: 'build', mode: 'primary', description: ${JSON.stringify(model)} }]));
  else if (args[0] === 'session') console.log('{"messages":[]}');
  else console.log(${JSON.stringify(ping.join('\n'))});
}, wait));
`,
    );
    chmodSync(bin, 0o755);
    if (process.platform === 'win32') writeFileSync(`${bin}.cmd`, '@node "%~dp0oc" %*\r\n');
    return { bin, slow: () => writeFileSync(join(dir, 'slow'), '') };
  };
  const first = cli('lmstudio/qwen');
  const second = cli('lmstudio/other');
  const { webview, last, dispose } = startHost({
    'harness.extraAgents': [
      // Named like Claude: left out. The member is the next entry with its id, with that entry's CLI and switch.
      { id: 'qwen', type: 'opencode', label: 'Claude', path: join(tmpdir(), 'no-such-cli') },
      { id: 'Qwen', type: 'opencode', label: 'Qwen', path: first.bin, enabled: true },
    ],
  });
  try {
    webview.send({ type: 'ready' });
    const qwen = () => last()?.agents.find((a) => a.id === 'qwen');
    await until(() => qwen()?.models?.length, 'qwen detected');
    assert.deepEqual([qwen()!.installed, qwen()!.enabled, qwen()!.version, qwen()!.models], [true, true, '2.4.5', ['lmstudio/qwen']]);

    // A permission picked on the card goes to that entry, not the one with the same id left out before it (P01S10C03).
    const entries = () => vscode.mock.settings['harness.extraAgents'] as any[];
    const left = JSON.stringify(entries()[0]);
    webview.send({ type: 'setMemberAgent', agent: 'qwen', permission: 'readonly', cliAgent: 'build' });
    await until(() => entries()[1].cliAgents?.readonly === 'build', 'saved to the member');
    assert.equal(JSON.stringify(entries()[0]), left);

    // Replaced by another entry with the same id while the old CLI still lists its models and agents: the old lists
    // come back last and are dropped; the card gets the new CLI's agents (P01S10C03).
    first.slow();
    webview.send({ type: 'command', command: 'refresh' });
    webview.send({ type: 'memberAgents', agent: 'qwen' });
    await new Promise((r) => setTimeout(r, 300));
    vscode.changeSetting('harness.extraAgents', [{ id: 'qwen', type: 'opencode', label: 'Qwen', path: second.bin, enabled: true }]);
    await new Promise((r) => setTimeout(r, 2500));
    assert.deepEqual(qwen()?.models, ['lmstudio/other']);
    const lists = webview.posted.filter((p) => p.type === 'memberAgents');
    assert.deepEqual(lists.map((p) => p.agents?.[0]?.description), ['lmstudio/other']);

    // Removed mid-run: the run ends on its old adapter; reading the quota afterwards finds nobody to ask.
    second.slow();
    webview.send({ type: 'send', text: '@Qwen hi', prefs: { mode: 'auto', profile: 'balanced', autonomy: 'readonly' } });
    await until(() => last()?.running, 'qwen running');
    vscode.changeSetting('harness.extraAgents', []);
    await until(() => (last()?.running === false ? true : undefined), 'run ended', 20_000);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(last()!.agents.some((a) => a.id === 'qwen'), false);
  } finally {
    dispose();
  }
});

test('add member: finds OpenCode and its agents, saves only what the user confirms, leaves the first message to them (P01S11C01)', async () => {
  // A stand-in OpenCode on PATH: it answers --version, --help and its agent list (or fails it while `broken` is in its
  // folder) and logs every call, so the test can tell nothing was run. A second copy further down PATH only says
  // which it is.
  const dir = mkdtempSync(join(tmpdir(), 'harness-oc-wizard-'));
  const bin = join(dir, 'opencode');
  const calls = join(dir, 'calls.log');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, args.join(' ') + '\\n');
process.stdin.resume();
process.stdin.on('end', () => {
  if (args[0] === '--version') return console.log('2.4.5');
  if (args[0] === '--help') return console.log('opencode <subcommand>');
  if (args[0] === 'debug' && fs.existsSync(${JSON.stringify(join(dir, 'broken'))})) {
    console.error('boom');
    process.exit(1);
  }
  if (args[0] === 'debug') {
    return console.log(JSON.stringify([
      { id: 'build', mode: 'primary' },
      { id: 'explore', mode: 'subagent' },
      { id: 'maid', mode: 'primary', description: 'Tidies up' },
      { id: 'plan', mode: 'primary' },
      { id: 'title', mode: 'primary', hidden: true },
    ]));
  }
  process.exit(2);
});
`,
  );
  chmodSync(bin, 0o755);
  if (process.platform === 'win32') writeFileSync(`${bin}.cmd`, '@node "%~dp0opencode" %*\r\n');
  const dir2 = join(dir, 'second');
  mkdirSync(dir2);
  writeFileSync(join(dir2, 'opencode'), `#!/usr/bin/env node\nconsole.log(process.argv[2] === '--version' ? '2.5.0' : 'opencode <subcommand>');\n`);
  chmodSync(join(dir2, 'opencode'), 0o755);
  if (process.platform === 'win32') writeFileSync(join(dir2, 'opencode.cmd'), '@node "%~dp0opencode" %*\r\n');
  const env = { PATH: process.env.PATH, LOCALAPPDATA: process.env.LOCALAPPDATA };
  process.env.PATH = `${dir}${delimiter}${dir2}${delimiter}${env.PATH}`;
  // Hermetic: OpenCode Desktop on this machine is not one of the candidates.
  process.env.LOCALAPPDATA = join(dir, 'no-desktop');
  // Its id is the one a name that can't be an id would once have been checked with.
  const old = { id: 'opencode-new', type: 'opencode', label: 'Old', path: join(dir, 'other'), future: 'kept' };
  const { webview, last, dispose } = startHost({ 'harness.language': 'en', 'harness.extraAgents': [old] });
  const m = vscode.mock;
  const members = () => m.settings['harness.extraAgents'] as any[];
  const mentions = () => webview.posted.filter((p) => p.type === 'mention').map((p) => p.name);
  const wizard = async (answers: typeof m.quickInputs, open = () => webview.send({ type: 'command', command: 'addMember' })) => {
    m.quickShown = [];
    m.quickInputs = [...answers];
    await open();
    assert.deepEqual(m.quickInputs, [], 'every answer was asked for');
    return m.quickShown;
  };
  const DEFAULT = "The CLI's default agent";
  const FILES = ['OpenCode 2.4.5', 'OpenCode 2.5.0', 'Choose the CLI file…', 'How to install OpenCode'];
  try {
    webview.send({ type: 'ready' });
    await until(() => last()?.agents.length, 'first state');

    // Both copies on PATH are listed. The agent list fails: only the CLI's default (and another folder) to pick, with
    // the reason. ← goes back to the files; one chosen that isn't OpenCode (node answers --version too) is refused
    // there; closing writes nothing.
    writeFileSync(join(dir, 'broken'), '');
    m.openDialog = process.execPath;
    let shown = await wizard(['OpenCode', 'OpenCode 2.4.5', '←', 'Choose the CLI file…', '✕']);
    assert.ok(shown[0].items?.includes('OpenCode') && shown[0].items.includes('Qwen Code'));
    assert.deepEqual(shown[1].items, FILES);
    assert.match(shown[2].placeholder ?? '', /No agents to pick .*boom/);
    assert.deepEqual(shown[2].items, [DEFAULT, 'Another config folder…']);
    assert.match(shown[4].placeholder ?? '', /can't be used: its help doesn't say it is OpenCode/);
    assert.deepEqual(shown[4].items, FILES);
    assert.deepEqual(members(), [old]);
    rmSync(join(dir, 'broken'));
    m.openDialog = undefined;

    // From the command palette, pick maid. A name already someone's is refused where it is typed; saved and on, the
    // member joins and its @name goes into the chat view's input, after the others in the settings (kept as they were).
    shown = await wizard(['OpenCode', 'OpenCode 2.4.5', 'maid', 'Claude', 'Maid', 'Save and enable'], () => m.commands.get('harness.addMember')!());
    assert.equal(last()!.conversation.messages.length, 0, 'the first message is the user’s to send');
    assert.ok(!readFileSync(calls, 'utf8').split('\n').some((l) => l.startsWith('run')), 'nothing ran');
    // Sent at once, the first message goes to the new member, while the other CLIs may still be checked.
    webview.send({ type: 'send', text: '@Maid hi', prefs: { mode: 'auto', profile: 'balanced', autonomy: 'readonly' } });
    assert.deepEqual(shown[2].items, [DEFAULT, 'build', 'maid', 'plan', 'A different agent for each permission…', 'Another config folder…']);
    assert.equal(shown[3].value, 'Maid', 'named after the agent');
    assert.deepEqual(shown[3].refused, ['“Claude” is already someone\'s name']);
    const maid = members()[1];
    assert.deepEqual(members()[0], old);
    assert.ok(maid.path.startsWith(dir), maid.path);
    assert.deepEqual({ ...maid, path: undefined }, { id: 'maid', type: 'opencode', label: 'Maid', path: undefined, enabled: true, cliAgents: { readonly: 'maid', auto: 'maid', full: 'maid' } });
    assert.deepEqual(mentions(), ['Maid']);
    await until(() => readFileSync(calls, 'utf8').split('\n').some((l) => l.startsWith('run')), 'maid ran');
    await until(() => last() && !last()!.running, 'run over');

    // After joining (P01S10C03): the card knows from the start there is no quota to meter. Opening it asks the CLI for
    // its agents once while the settings stay the same. Two permissions picked in a row both go into the member's own
    // entry; back to the CLI default drops the key, and the field once none is left.
    await until(() => last()?.agents.find((a) => a.id === 'maid')?.limits?.weekly === null, 'no quota windows');
    const lists = () => webview.posted.filter((p) => p.type === 'memberAgents');
    const asked = () => readFileSync(calls, 'utf8').split('\n').filter((l) => l.startsWith('debug')).length;
    const before = asked();
    webview.send({ type: 'memberAgents', agent: 'maid' });
    webview.send({ type: 'memberAgents', agent: 'maid' });
    await until(() => lists().length === 2, 'agent lists');
    assert.deepEqual(lists()[1].agents.map((a: { id: string }) => a.id), ['build', 'maid', 'plan']);
    assert.equal(asked(), before + 1, 'the CLI is asked once');
    assert.deepEqual(last()!.agents.find((a) => a.id === 'maid')!.cliAgents, { readonly: 'maid', auto: 'maid', full: 'maid' });
    webview.send({ type: 'setMemberAgent', agent: 'maid', permission: 'readonly', cliAgent: 'plan' });
    webview.send({ type: 'setMemberAgent', agent: 'maid', permission: 'full', cliAgent: 'build' });
    await until(() => members()[1].cliAgents?.full === 'build', 'both saved');
    assert.deepEqual(members()[1], { ...maid, cliAgents: { readonly: 'plan', auto: 'maid', full: 'build' } });
    assert.deepEqual(members()[0], old);
    await until(() => last()?.agents.find((a) => a.id === 'maid')?.cliAgents?.readonly === 'plan', 'the card shows it');
    for (const permission of ['readonly', 'auto', 'full'] as const) webview.send({ type: 'setMemberAgent', agent: 'maid', permission });
    await until(() => !('cliAgents' in members()[1]), 'back to the default');

    // One agent per permission, the others on the CLI's default; saved disabled: no @name. A name that can't be an id
    // gets one on its own step. Another window saves a member named "Planner" before the user confirms id `planner`:
    // ids and names are both @names, so it is said, and the name is asked again rather than saving a clash.
    const other = { id: 'other', type: 'opencode', label: 'Planner' };
    shown = await wizard([
      'OpenCode',
      'OpenCode 2.4.5',
      'A different agent for each permission…',
      'plan',
      DEFAULT,
      DEFAULT,
      '計畫',
      'planner',
      () => {
        m.settings['harness.extraAgents'] = [...members(), other];
        return 'Save as disabled';
      },
      'Plans',
      'Save as disabled',
    ]);
    assert.match(shown[7].prompt ?? '', /“計畫” can't be an id/);
    assert.ok(m.warnings.includes("“planner” is already a member's name or id in your settings: pick another name"));
    assert.deepEqual(members()[2], other);
    assert.deepEqual(members()[3].cliAgents, { readonly: 'plan' });
    assert.equal(members()[3].label, 'Plans');
    assert.equal(members()[3].enabled, false);
    assert.deepEqual(mentions(), ['Maid']);

    // The write fails: said, and saving again works. A workspace that sets its own members wins: no @name either.
    m.updateFails = 'disk full';
    m.workspaceSettings['harness.extraAgents'] = [];
    shown = await wizard([
      'OpenCode',
      'OpenCode 2.4.5',
      DEFAULT,
      'Helper',
      'Save and enable',
      () => {
        m.updateFails = undefined;
        return 'Save and enable';
      },
    ]);
    assert.ok(m.warnings.includes("Couldn't save the member: disk full"));
    assert.deepEqual({ ...members()[4], path: undefined }, { id: 'helper', type: 'opencode', label: 'Helper', path: undefined, enabled: true });
    assert.ok(m.warnings.some((w) => w.includes("this workspace sets its own members")));
    assert.deepEqual(mentions(), ['Maid']);

    // A workspace list is the one in effect: a mapping changed there is written there, the user's list untouched.
    const mine = JSON.stringify(members());
    m.workspaceSettings['harness.extraAgents'] = [{ id: 'ws', type: 'opencode', label: 'Ws', path: bin, future: 'kept' }];
    vscode.changeSetting('harness.extraAgents', members());
    webview.send({ type: 'setMemberAgent', agent: 'ws', permission: 'full', cliAgent: 'build' });
    await until(() => (m.workspaceSettings['harness.extraAgents'] as any[])[0].cliAgents, 'saved in the workspace');
    assert.deepEqual(m.workspaceSettings['harness.extraAgents'], [{ id: 'ws', type: 'opencode', label: 'Ws', path: bin, future: 'kept', cliAgents: { full: 'build' } }]);
    assert.equal(JSON.stringify(members()), mine);
  } finally {
    dispose();
    process.env.PATH = env.PATH;
    if (env.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = env.LOCALAPPDATA;
    m.workspaceSettings = {};
    m.updateFails = undefined;
    m.quickInputs = [];
  }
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

test('P01S15: a queued message never answers a card, original work resumes once and stop invalidates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-ask-'));
  const bin = join(dir, 'cli');
  const log = join(dir, 'events');
  writeFileSync(bin, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('2.1.345'); process.exit(); }
if (process.argv.includes('/usage') || process.argv.includes('--no-session-persistence')) process.exit();
const record = text => require('node:fs').appendFileSync(__dirname + '/events', text + '\\n');
const out = x => console.log(JSON.stringify(x));
if (!process.argv.includes('--permission-prompt-tool')) {
  process.stdin.once('data', () => {
    record('plain');
    out({ type: 'result', subtype: 'success', result: 'No card' });
    process.stdin.destroy();
  });
  return;
}
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const ev = JSON.parse(line);
  if (ev.type === 'user') {
    if (!process.argv.includes('--permission-prompt-tool') || !process.argv.includes('--mcp-config')) process.exit(3);
    record('run');
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Ready?' }] } });
    out({ type: 'control_request', request_id: 'q', request: {
      subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 't',
      input: { questions: [{ question: 'Which?', options: [{ label: 'Unit' }, { label: 'Full' }] }] }
    } });
  } else if (ev.type === 'control_response') {
    record(ev.response.response.updatedInput.answers['Which?']);
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't' }] } });
    out({ type: 'result', subtype: 'success', result: 'Done' });
  }
});
`, { mode: 0o755 });
  if (process.platform === 'win32') writeFileSync(bin + '.cmd', '@node "%~dp0\\cli" %*\r\n');
  const { webview, last, dispose, context } = startHost({ 'harness.agents.claude.path': bin });
  // Exercise the same inbound path as Telegram without starting a bot.
  const phone = context.subscriptions.find((d: any) => d.telegram?.host)?.telegram.host;
  assert.ok(phone);
  const runs = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  const card = () => last()?.conversation.messages.at(-1)?.questions?.[0];
  const send = (text: string) => webview.send({ type: 'send', text, prefs: last()!.prefs });
  try {
    webview.send({ type: 'ready' });
    await until(() => last()?.agents.every((a) => a.installed), 'agents');
    void send('@claude test');
    const first = await until(card, 'question');
    assert.equal(first.status, 'waiting');
    await send('Unit');
    await until(() => last()?.queue[0]?.text === 'Unit', 'queued');
    assert.equal(card()?.status, 'waiting');
    assert.deepEqual(runs(), ['run']);
    await webview.send({ type: 'unqueue', id: last()!.queue[0].id });
    await until(() => last()?.queue.length === 0, 'withdrawn');
    const reply = { type: 'answerQuestion', cardId: first.id, reply: { answers: { 0: { options: ['0'] } } } };
    await phone.post({ ...reply, reply: { answers: { 0: { options: ['1'] } } } });
    await webview.send(reply);
    await webview.send(reply);
    await until(() => !last()?.running && card()?.status === 'answered', 'answer');
    assert.deepEqual(runs(), ['run', 'Unit']);
    assert.equal(last()!.conversation.messages.filter((m) => m.role === 'user').length, 1);
    void send('@claude again');
    await until(() => card()?.status === 'waiting', 'next card');
    await webview.send(reply);
    await webview.send({ type: 'stop' });
    await until(() => !last()?.running && card()?.status === 'interrupted', 'stop');
    assert.deepEqual(runs(), ['run', 'Unit', 'run']);
    void phone.post({ type: 'send', text: '@claude mobile', prefs: last()!.prefs });
    await until(() => runs().length === 4, 'mobile run');
    assert.equal(runs()[3], 'plain');
    await until(() => !last()?.running && last()?.conversation.messages.at(-1)?.status === 'done', 'mobile completed');
    assert.equal(card(), undefined);
  } finally {
    dispose();
  }
});

test('CLI bridges: guides ship with the extension; drafts wait for the user; onboarding text stands alone (P01S11C03)', async () => {
  const { root, webview, last, dispose } = startHost({ 'harness.language': 'en' });
  const m = vscode.mock;
  const pkg = resolve(__dirname, '..');
  const guides = join(pkg, 'docs', 'cli-bridges');
  try {
    webview.send({ type: 'ready' });
    await until(() => last(), 'first state');
    // A colleague with only the VSIX gets every page: the folder is shipped and each known CLI has one.
    assert.match(readFileSync(join(pkg, '.vscodeignore'), 'utf8'), /^!docs\/cli-bridges\/\*\*\r?$/m);
    for (const b of BRIDGE_BRANDS) assert.ok(existsSync(join(guides, `${b.id}.md`)), b.id);

    // Opening: a known CLI's page, or the shared guide when the user picks another CLI.
    await m.commands.get('harness.openBridgeGuide')!('qwen-code');
    assert.equal(m.opened.at(-1)?.path, join(guides, 'qwen-code.md'));
    m.quickPick = '';
    await m.commands.get('harness.openBridgeGuide')!();
    assert.equal(m.opened.at(-1)?.path, join(guides, 'README.md'));

    // Drafting only fills the input: the guide's path and the CLI, then the user's task. Nothing is sent or run.
    const before = webview.posted.length;
    await m.commands.get('harness.draftBridge')!('goose');
    m.quickPick = '';
    await m.commands.get('harness.draftBridge')!();
    const drafts = webview.posted.slice(before).filter((p) => p.type === 'draft').map((p) => p.text as string);
    assert.deepEqual(drafts, [
      `Following \`${join(guides, 'goose.md')}\`, call Goose through the shell to: `,
      `Following \`${join(guides, 'README.md')}\`, call <CLI> through the shell to: `,
    ]);
    assert.ok(webview.posted.slice(before).every((p) => p.type !== 'state' || !p.state.running), 'nothing ran');

    // The draft stays in the chat the user was last in. The editor tab stays in front (active) while the user is in the
    // side bar, so only the focus tells them apart; a tab just opened is the chat in front and in focus.
    await webview.send({ type: 'ready' });
    const moved = m.commands.get('harness.openInEditor')!();
    await until(() => webview.posted.some((m) => m.type === 'takeDraft'), 'draft requested');
    await webview.send({ type: 'sidebarDraft', draft: '' });
    await moved;
    const panel = m.panels.at(-1)!;
    const tab = panel.webview;
    try {
      await tab.send({ type: 'ready' });
      const drafted = (w: { posted: any[] }, from: number) => w.posted.slice(from).filter((p) => p.type === 'draft').length;
      const draftFrom = async (focus: { send: (m: any) => unknown } | undefined) => {
        if (focus) await focus.send({ type: 'focus' });
        const [inTab, inSide] = [tab.posted.length, webview.posted.length];
        await m.commands.get('harness.draftBridge')!('aider');
        return [drafted(tab, inTab), drafted(webview, inSide)];
      };
      assert.deepEqual(await draftFrom(undefined), [1, 0], 'a tab just opened');
      assert.deepEqual(await draftFrom(webview), [0, 1], 'from the side bar, the editor tab still in front');
      assert.deepEqual(await draftFrom(tab), [1, 0], 'back in the editor tab');
    } finally {
      panel.dispose();
    }

    // The onboarding text carries everything an outside agent needs: this machine's folder, part 2 and the CLI's page.
    await m.commands.get('harness.copyOnboarding')!('kimi-code');
    const kimi = m.clipboard;
    assert.ok(kimi.includes(join(root, 'global', 'cli-descriptors')), 'the real descriptor folder');
    assert.match(kimi, /## Part 2 — Onboarding/);
    assert.doesNotMatch(kimi, /## Part 1/);
    assert.match(kimi, /^# Kimi Code CLI$/m);
    for (const field of ['schemaVersion', 'id', 'label', 'command', 'args', 'agentDiscovery', 'envNames']) assert.ok(kimi.includes(`"${field}"`), field);
    for (const check of ['Executable and version', 'ACP handshake and options', 'Read-only', 'Stop']) assert.ok(kimi.includes(`| ${check} |`), check);
    m.quickPick = '';
    await m.commands.get('harness.copyOnboarding')!();
    assert.match(m.clipboard, /## Part 2 — Onboarding/);
    // An unknown CLI's only route may be a bridge page: the text says what goes in one.
    assert.match(m.clipboard, /### A bridge page/);
    assert.doesNotMatch(m.clipboard, /^# Kimi Code CLI$/m);
    // Closing the picker copies nothing.
    m.quickPick = 'no such item';
    m.clipboard = 'kept';
    await m.commands.get('harness.copyOnboarding')!();
    assert.equal(m.clipboard, 'kept');

    // The descriptor folder is per user (global storage), made on first open.
    await m.commands.get('harness.openDescriptorDir')!();
    assert.ok(existsSync(join(root, 'global', 'cli-descriptors')));
    assert.equal(m.external.at(-1), join(root, 'global', 'cli-descriptors'));
  } finally {
    m.quickPick = undefined;
    dispose();
  }
});

test('P01S15C02: Codex can ask on the read-only panel, never on the phone', async (ctx) => {
  const { webview, last, dispose, context } = startHost();
  const phone = context.subscriptions.find((d: any) => d.telegram?.host)?.telegram.host;
  const runs: string[] = [];
  ctx.mock.method(CodexAdapter.prototype, 'run', async (req: Parameters<CodexAdapter['run']>[0]) => {
    runs.push(req.autonomy + (req.askUser ? ':card' : ':plain'));
    return { ok: true, text: 'Ready.' };
  });
  try {
    await webview.send({ type: 'ready' });
    await until(() => last()?.agents.every((a) => a.installed), 'agents');
    const message = { type: 'send', text: '@codex hello', prefs: { ...last()!.prefs, autonomy: 'readonly' } };
    await webview.send(message);
    await until(() => runs.length === 1 && !last()?.running, 'desktop');
    await phone.post(message);
    await until(() => runs.length === 2 && !last()?.running, 'phone');
    assert.deepEqual(runs, ['readonly:card', 'readonly:plain']);
  } finally {
    dispose();
  }
});

test('CLI detectors: tier-three onboarding comes from the installed guide and tier-two directory entries cannot register a member', async (ctx) => {
  const bin = mkdtempSync(join(tmpdir(), 'harness-catalogue-'));
  const oldPath = process.env.PATH;
  const log = join(bin, 'calls');
  writeFileSync(log, '');
  for (const name of ['aider', 'qwen']) {
    const file = join(bin, name);
    writeFileSync(
      file,
      '#!/usr/bin/env node\n' +
        'const args=process.argv.slice(2);require("fs").appendFileSync(' +
        JSON.stringify(log) +
        ',JSON.stringify(args)+"\\n");' +
        'if(args.join(" ")==="--version") console.log("1.2.3"); else process.exitCode=78;',
    );
    chmodSync(file, 0o755);
    if (process.platform === 'win32') writeFileSync(file + '.cmd', '@node "%~dp0' + name + '" %*\r\n');
  }
  process.env.PATH = bin + delimiter + oldPath;
  const { webview, dispose } = startHost({ 'harness.language': 'en', 'harness.extraAgents': [] });
  ctx.after(() => {
    dispose();
    process.env.PATH = oldPath;
    rmSync(bin, { recursive: true, force: true });
  });
  const m = vscode.mock;
  mkdirSync(join(m.workspaceDir, '.qwen', 'agents'), { recursive: true });
  writeFileSync(join(m.workspaceDir, '.qwen', 'agents', 'worker.md'), '---\nname: Local Worker\ndescription: reads files\n---\nprivate prompt');
  webview.send({ type: 'ready' });
  m.quickInputs = ['Aider', 'Copy onboarding instructions'];
  await m.commands.get('harness.addMember')!();
  assert.deepEqual(m.quickInputs, []);
  assert.match(m.clipboard, /Onboarding Aider to Harness/);
  const trusted = m.trusted;
  try {
    m.trusted = false;
    m.quickInputs = ['Qwen Code', shown => {
      assert.ok(!shown.items?.includes('Local Worker'), 'restricted mode ignores project definitions');
      return '✕';
    }];
    await m.commands.get('harness.addMember')!();
    assert.deepEqual(m.quickInputs, []);
  } finally {
    m.trusted = trusted;
  }
  m.quickInputs = [
    'Qwen Code',
    (shown) => {
      assert.ok(shown.items?.includes('Local Worker'));
      assert.ok(!shown.items?.some((item) => /save/i.test(item)));
      return 'Open the bridge guide';
    },
  ];
  await m.commands.get('harness.addMember')!();
  assert.deepEqual(m.quickInputs, []);
  assert.equal(m.opened.at(-1)?.path, join(resolve(__dirname, '..'), 'docs', 'cli-bridges', 'qwen-code.md'));
  assert.deepEqual(m.settings['harness.extraAgents'], []);
  assert.ok(
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .every((args) => args === '["--version"]'),
  );
});
