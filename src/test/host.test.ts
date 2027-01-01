import { CodexAdapter } from '../core/agents/codex';
// Extension host end-to-end: activation → webview → chat flows, with `vscode` mocked and
// fake CLIs replaying recorded streams (no quota spent).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { acpStandIn, fakeCli, fakeCliSeq, fakeReplyCli } from './helpers';
import { setLooks } from '../core/appearance';
import { ViewChannel } from '../host/viewChannel';
import { ViewReceiver } from '../viewSync';
import type { ChatMessage, ViewState } from '../core/types';
import { activate } from '../extension';
import { newConversation } from '../core/orchestrator';
import { ConversationStore } from '../host/store';
import { ChatNumbers } from '../host/chatNumbers';
import { OpenChats } from '../host/openChats';
import { BRIDGE_BRANDS } from '../host/cliBridges';
import { silentCli } from './session-host';
import * as vscode from './vscode-mock';
import { t as i18n } from '../i18n';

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
  const view = vscode.fakeView(webview);
  vscode.mock.viewProviders.get('harness.chat').resolveWebviewView(view);
  const states = () => webview.posted.filter((m) => m.type === 'state').map((m) => m.state as ViewState);
  const last = () => states().at(-1);
  const dispose = () => {
    for (const d of context.subscriptions) d.dispose?.();
  };
  return { root, webview, view, last, dispose, context };
}

test('view sync: incremental updates match full snapshots without repeating history or earlier output', () => {
  const channel = new ViewChannel();
  const view = new ViewReceiver();
  const messages: ChatMessage[] = Array.from({ length: 1000 }, (_, i) => ({
    id: String(i), role: 'agent', parts: [{ type: 'text', text: 'a'.repeat(2048) }], status: 'done', createdAt: i,
  }));
  const a = messages[500];
  const b = messages[999];
  a.status = b.status = 'streaming';
  const state = {
    conversation: { id: 'A', messages, title: 'test', sessions: {}, createdAt: 1, updatedAt: 1 },
    history: [{ id: 'A', title: 'old title', updatedAt: 1 }], workspace: 'test',
    agents: [], running: true, queue: [], prefs: { mode: 'auto', profile: 'balanced', autonomy: 'auto', autopilot: false },
    trusted: true, locale: 'en', telegram: { state: 'off' },
  } as ViewState;
  const deliver = () => {
    const wire = JSON.stringify(channel.frame(state));
    assert.ok(wire);
    const got = view.receive(JSON.parse(wire));
    assert.deepEqual(got, JSON.parse(JSON.stringify(state)));
    return { got: got!, wire };
  };
  const initial = deliver().got;
  assert.equal(channel.frame(state), undefined, 'no changes to publish');
  const text = a.parts[0];
  assert.ok(text.type === 'text');
  text.text += '三';
  b.parts.push({ type: 'tool', id: '1', name: 'Read', status: 'running' });
  const { got, wire } = deliver();
  assert.ok(wire.length < 500 && !wire.includes('old title') && !wire.includes('aaaa'), 'only new text and the new tool');
  assert.equal(got.conversation.messages[0], initial.conversation.messages[0]);
  assert.notEqual(got.conversation.messages[500], initial.conversation.messages[500]);
  assert.equal(initial.conversation.messages[999].parts.length, 1);
  const tool = b.parts[1];
  assert.ok(tool.type === 'tool');
  tool.status = 'ok';
  text.text = 'replacement';
  a.status = 'error';
  a.error = 'error';
  state.conversation.sessions.codex = { id: 'thread', seen: 3 };
  state.history[0].title = 'new title';
  delete state.workspace;
  deliver();
  delete a.error;
  a.parts.length = 0;
  b.status = 'done';
  state.running = false;
  messages.push({ ...a, id: 'new' });
  deliver();
  messages.splice(998, 2);
  deliver();
});

test('view sync: a missed frame, a switched chat and a second view cannot mix or duplicate text', () => {
  const sender = new ViewChannel();
  const receiver = new ViewReceiver();
  const part = { type: 'text', text: 'A' };
  const state = { conversation: { id: 'A', messages: [{ id: 'a', parts: [part] }] } } as ViewState;
  const send = () => JSON.parse(JSON.stringify(sender.frame(state)));
  receiver.receive(send());
  part.text += '1';
  const missed = send();
  part.text += '2';
  const gap = send();
  assert.equal(receiver.receive(gap), undefined);
  assert.equal(new ViewReceiver().receive(missed), undefined);
  assert.equal(sender.matches(receiver.revision), false);
  sender.reset();
  const snapshot = send();
  assert.equal(snapshot.type, 'state');
  assert.deepEqual(receiver.receive(snapshot), state);
  assert.equal(receiver.receive(gap), undefined);
  state.conversation.id = 'B';
  part.text = 'B';
  const switched = send();
  assert.equal(switched.type, 'state');
  assert.deepEqual(receiver.receive(switched), state);
  assert.equal(receiver.receive({ ...gap, revision: switched.revision + 1 }), undefined);
  part.text += '!';
  const final = send();
  assert.deepEqual(receiver.receive(final), state);
  assert.equal(receiver.receive(final), undefined);
  assert.equal(new ViewChannel().frame(state)?.type, 'state');
});

/** Counts what a page is sent, and reads the last of it and the host's own state. */
function watched(webview: ReturnType<typeof vscode.fakeWebview>) {
  const frames: any[] = [];
  const post = webview.postMessage;
  webview.postMessage = (m) => {
    if (m.type === 'state' || m.type === 'stateDelta') frames.push(JSON.parse(JSON.stringify(m)));
    return post(m);
  };
  const shown = () => webview.posted.filter((m) => m.type === 'state').at(-1)?.state as ViewState;
  const host = async () => {
    await webview.send({ type: 'syncState', revision: -1 });
    return shown();
  };
  return { frames, shown, host };
}
/** Longer than the host waits to put changes together. */
const settled = () => new Promise((r) => setTimeout(r, 150));

test('P01S35C01: a tab out of view gets nothing while it works, then all of it at once', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-unseen-'));
  const release = join(dir, 'release');
  const { last, webview, dispose } = startHost({ 'harness.agents.claude.path': silentCli({ calls: join(dir, 'calls'), release, early: true }) });
  t.after(dispose);
  await webview.send({ type: 'ready' });
  await until(() => last()?.agents.every((a) => a.installed), 'agents');
  await vscode.mock.commands.get('harness.newTab')!();
  const tab = vscode.mock.panels.at(-1)!;
  await vscode.mock.commands.get('harness.newTab')!();
  assert.deepEqual([tab.active, tab.visible], [false, true], 'beside the tab in use');
  const { frames, shown, host } = watched(tab.webview);
  await tab.webview.send({ type: 'ready' });
  const run = tab.webview.send({ type: 'send', text: '@claude fix the login', prefs: shown().prefs });
  const answer = () => shown().conversation.messages.find((m) => m.agent === 'claude');
  await until(() => answer()?.parts.some((p) => p.type === 'text'), 'the words of a tab in view without the focus');
  await settled();

  tab.setVisible(false);
  frames.length = 0;
  const label = JSON.stringify([tab.title, tab.iconPath]);
  writeFileSync(release, '');
  await run;
  await until(() => JSON.stringify([tab.title, tab.iconPath]) !== label, 'its label follows the work');
  await settled();
  assert.deepEqual([frames.length, answer()?.status], [0, 'streaming']);

  tab.setVisible(true);
  assert.deepEqual([frames.length, frames[0]?.type, answer()?.status, shown().running], [1, 'stateDelta', 'done', false]);
  const caught = shown();
  assert.deepEqual(caught, await host(), 'nothing missing');
  frames.length = 0;
  tab.setVisible(true);
  assert.equal(frames.length, 0, 'moving the focus sends nothing by itself');
});

test('P01S35C01: a tab out of view still hears what a reload or its input needs, once', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-unseen-'));
  const release = join(dir, 'release');
  const { last, webview, dispose, context } = startHost({ 'harness.agents.claude.path': silentCli({ calls: join(dir, 'calls'), release, early: true }) });
  t.after(dispose);
  await webview.send({ type: 'ready' });
  await until(() => last()?.agents.every((a) => a.installed), 'agents');
  await vscode.mock.commands.get('harness.newTab')!();
  const tab = vscode.mock.panels.at(-1)!;
  const { frames, shown, host } = watched(tab.webview);
  const sent = async () => (await settled(), frames.splice(0).map((f) => f.type));
  tab.setVisible(false);

  await tab.webview.send({ type: 'ready' });
  assert.deepEqual(await sent(), ['state'], 'a page that loads');
  await tab.webview.send({ type: 'syncState', revision: -1 });
  assert.deepEqual(await sent(), ['state'], 'a page that missed an update');
  await tab.webview.send({ type: 'prefs', prefs: { ...shown().prefs, profile: 'max' } });
  assert.deepEqual([await sent(), shown().prefs.profile], [['stateDelta'], 'max']);

  const run = tab.webview.send({ type: 'send', text: '@claude fix the login', prefs: shown().prefs });
  await until(() => shown().conversation.messages.length, 'the chat is no longer empty');
  assert.equal((await sent()).length, 1, 'its first message, and nothing for the answer that follows');

  await tab.webview.send({ type: 'send', text: '@claude and the logout', prefs: shown().prefs });
  assert.deepEqual(await sent(), [], 'a message waiting its turn');
  const [{ id }] = (await host()).queue;
  frames.length = 0;
  await tab.webview.send({ type: 'unqueue', id });
  assert.deepEqual([await sent(), shown().returned], [['stateDelta'], [{ id, text: '@claude and the logout' }]], 'text on its way back');
  await tab.webview.send({ type: 'returnedReceived', ids: [id] });
  writeFileSync(release, '');
  await run;
  assert.deepEqual(await sent(), [], 'only once');

  const phone = context.subscriptions.find((d: any) => d.telegram?.host).telegram.host;
  const before = shown().conversation.id;
  await phone.post({ type: 'newChat' });
  assert.deepEqual([await sent(), shown().conversation.id !== before], [['state'], true], 'another chat in its place');
  tab.setVisible(true);
  const caught = shown();
  assert.deepEqual(caught, await host());
});

test('P01S35C01: the side bar waits while it is closed, whichever chat it shows', async (t) => {
  const { view, webview, dispose } = startHost();
  t.after(dispose);
  const { frames, shown, host } = watched(webview);
  await webview.send({ type: 'ready' });
  await until(() => shown()?.agents.every((a) => a.installed), 'agents');
  await webview.send({ type: 'send', text: '@claude hi', prefs: shown().prefs });
  await settled();
  const chat = shown().conversation.id;
  view.setVisible(false);
  frames.length = 0;
  await webview.send({ type: 'send', text: '@claude again', prefs: shown().prefs });
  await settled();
  assert.equal(frames.length, 0);

  await vscode.mock.commands.get('harness.sidebar.newChat')!();
  await settled();
  assert.deepEqual([frames.map((f) => f.type), shown().conversation.id !== chat], [['state'], true]);
  await webview.send({ type: 'openChat', id: chat });
  await settled();
  assert.deepEqual([frames.length, shown().conversation.id, shown().conversation.messages.length], [2, chat, 4]);
  await webview.send({ type: 'send', text: '@claude once more', prefs: shown().prefs });
  await settled();
  assert.equal(frames.length, 2, 'the other chat waits in the same page too');

  view.setVisible(true);
  assert.deepEqual([frames.length, shown().conversation.messages.length], [3, 6]);
  const caught = shown();
  assert.deepEqual(caught, await host());
});

test('view sync: send a small patch for preferences and a snapshot on reconnect or a missed update', async () => {
  const { webview, last, dispose } = startHost();
  const frames: any[] = [];
  const post = webview.postMessage;
  webview.postMessage = (m) => {
    if (m.type === 'state' || m.type === 'stateDelta') frames.push(JSON.parse(JSON.stringify(m)));
    return post(m);
  };
  try {
    await webview.send({ type: 'ready' });
    const initial = await until(last, 'first state');
    assert.equal(frames[0].type, 'state');
    await webview.send({ type: 'prefs', prefs: { ...initial.prefs, mode: 'team' } });
    await until(() => last()?.prefs.mode === 'team', 'updated preferences');
    assert.equal(frames.at(-1).type, 'stateDelta');
    assert.ok(!JSON.stringify(frames.at(-1)).includes('"messages"'));
    await webview.send({ type: 'syncState', revision: -1 });
    assert.equal(frames.at(-1).type, 'state');
    assert.equal(frames.at(-1).state.prefs.mode, 'team');
    await webview.send({ type: 'ready' });
    assert.equal(frames.at(-1).type, 'state');
  } finally {
    dispose();
  }
});

test('saving: an interrupted write leaves the last complete file readable; retry replaces it without backups', async () => {
  const storageUri = vscode.Uri.file(mkdtempSync(join(tmpdir(), 'harness-replace-')));
  const context: any = { storageUri, workspaceState: vscode.memento() };
  const store = new ConversationStore(context);
  const chat = { ...newConversation(), title: 'original' };
  chat.messages.push({ id: 'x', role: 'user', status: 'done', createdAt: 1, parts: [] });
  await store.save(chat);
  const write = vscode.workspace.fs.writeFile;
  vscode.workspace.fs.writeFile = async (uri, data) => {
    await write(uri, data.slice(0, 12));
    throw new Error('ENOSPC');
  };
  try {
    chat.title = 'replacement';
    await store.save(chat);
  } finally {
    vscode.workspace.fs.writeFile = write;
  }
  assert.equal(store.saveStatus(chat.id), 'failed');
  const fresh = new ConversationStore(context);
  assert.equal((await fresh.load(chat.id))?.title, 'original');
  assert.deepEqual(readdirSync(join(storageUri.fsPath, 'conversations')), [chat.id + '.json']);
  await store.retry(chat);
  assert.equal((await fresh.load(chat.id))?.title, 'replacement');
  assert.deepEqual(readdirSync(join(storageUri.fsPath, 'conversations')), [chat.id + '.json']);
});

test('history: saving chat 101 keeps the oldest on disk; more reveals it and only explicit deletion removes it', async () => {
  const { webview, last, dispose, context } = startHost();
  try {
    const store = new ConversationStore(context);
    const oldest = newConversation();
    for (let i = 0; i <= 100; i++) {
      const chat = i ? newConversation() : oldest;
      chat.updatedAt = i + 1;
      chat.title = 'chat ' + i;
      chat.messages.push({ id: 'x', role: 'user', status: 'done', createdAt: i + 1, parts: [] });
      await store.save(chat, false);
    }
    assert.equal(store.list().length, 101);
    assert.equal((await new ConversationStore(context).load(oldest.id))?.title, 'chat 0');
    await webview.send({ type: 'ready' });
    await until(() => last()?.moreHistory, 'first page');
    assert.equal(last()!.history.length, 100);
    assert.equal(last()!.history[0].title, 'chat 100');
    await webview.send({ type: 'moreHistory' });
    await until(() => last()?.history.length === 101, 'next page');
    assert.ok(!last()!.moreHistory);
    assert.equal(last()!.history.at(-1)!.id, oldest.id);
    await webview.send({ type: 'openChat', id: oldest.id });
    await until(() => last()?.conversation.id === oldest.id, 'open oldest');
    vscode.mock.confirmNextWarning = true;
    await webview.send({ type: 'historyAction', action: 'delete', project: last()!.historyProject, id: oldest.id });
    await until(() => last()?.history.length === 100, 'deleted');
    assert.equal(await store.load(oldest.id), undefined);
  } finally {
    dispose();
  }
});

test('saving: retain the latest text, retry once and isolate unsaved chats from the disk index', async () => {
  const storageUri = vscode.Uri.file(mkdtempSync(join(tmpdir(), 'harness-save-')));
  const context: any = { storageUri, workspaceState: vscode.memento() };
  const transitions: unknown[] = [];
  const a = newConversation();
  a.messages.push({ id: 'a', role: 'user', status: 'done', createdAt: 1, parts: [{ type: 'text', text: 'old' }] });
  const b = { ...newConversation(), title: 'B', messages: [...a.messages] };
  const store = new ConversationStore(context, () => transitions.push(store.saveStatus(a.id)));
  const write = vscode.workspace.fs.writeFile;
  let failed = true;
  let attempts = 0;
  vscode.workspace.fs.writeFile = async (uri, data) => {
    if (uri.fsPath.endsWith(a.id + '.json.tmp')) {
      attempts++;
      if (failed) throw new Error('ENOSPC');
    }
    return write(uri, data);
  };
  try {
    await store.save(a);
    a.messages[0] = { ...a.messages[0], parts: [{ type: 'text', text: 'new' }] };
    await store.save(a);
    await store.save(b);
    assert.deepEqual(transitions, ['failed'], 'one warning even across checkpoints');
    assert.deepEqual(store.list().map((e) => e.id), [b.id]);
    assert.equal(store.history().filter((e) => e.unsaved && e.id === a.id).length, 1);
    assert.deepEqual((await store.load(a.id))?.messages, a.messages);
    await Promise.all([store.retry(a, false), store.retry(a, false)]);
    assert.equal(attempts, 3, 'a second click does not add a write');
    assert.equal(store.saveStatus(a.id), 'retryFailed');
    failed = false;
    await store.retry(a, false);
    assert.equal(store.lastId(), b.id, 'retrying a tab does not take over the sidebar');
    assert.deepEqual(transitions, ['failed', 'retrying', 'retryFailed', 'retrying', undefined]);
    const fresh = new ConversationStore(context);
    assert.deepEqual((await fresh.load(a.id))?.messages, a.messages);
    assert.equal(fresh.history().filter((e) => e.id === a.id && !e.unsaved).length, 1);
    await store.retry(a);
    assert.equal(attempts, 4, 'stale retry after success ignored');
  } finally {
    vscode.workspace.fs.writeFile = write;
  }
});

test('saving: index failure, automatic recovery and deletion while a failed save is pending', async () => {
  const storageUri = vscode.Uri.file(mkdtempSync(join(tmpdir(), 'harness-index-')));
  const state = vscode.memento();
  const update = state.update;
  const store = new ConversationStore({ storageUri, workspaceState: state } as any);
  const c = newConversation();
  c.messages.push({ id: 'a', role: 'user', status: 'done', createdAt: 1, parts: [] });
  let fail = false;
  state.update = async (key, value) => {
    if (fail && key === 'harness.conversations' && Array.isArray(value) && value.length) throw new Error('write failed');
    return update(key, value);
  };
  await store.save(c);
  fail = true;
  c.title = 'new title';
  await store.save(c);
  assert.equal(store.saveStatus(c.id), 'failed');
  assert.equal(store.history().length, 1);
  assert.equal(store.history()[0].title, 'new title');
  fail = false;
  await store.save(c);
  assert.equal(store.saveStatus(c.id), undefined);
  assert.equal(store.list()[0].title, 'new title');
  fail = true;
  await store.save(c);
  const retry = store.retry(c);
  const removed = store.remove(c.id);
  await Promise.all([retry, removed]);
  assert.equal(store.saveStatus(c.id), undefined);
  assert.equal(await store.load(c.id), undefined);
  assert.deepEqual(store.history(), []);
});

test('saving: retry targets the chat on screen and never resends the prompt', async () => {
  const { webview, last, dispose, context } = startHost();
  const write = vscode.workspace.fs.writeFile;
  let blocked = true;
  vscode.workspace.fs.writeFile = async (uri, data) => {
    if (blocked && uri.fsPath.startsWith(context.storageUri.fsPath) && uri.fsPath.endsWith('.json.tmp')) throw new Error('ENOSPC');
    return write(uri, data);
  };
  try {
    webview.send({ type: 'ready' });
    const ready = await until(() => last()?.agents.some((a) => a.id === 'claude' && a.installed) ? last() : undefined, 'Claude detected');
    const id = ready.conversation.id;
    webview.send({ type: 'send', text: '@claude read version', prefs: ready.prefs });
    await until(() => last()?.saveStatus === 'failed' && !last()?.running, 'failed save shown');
    assert.equal(last()!.history.find((e) => e.id === id)?.unsaved, true);
    await webview.send({ type: 'retrySave', id: 'other' });
    await webview.send({ type: 'ready' });
    assert.equal(last()?.saveStatus, 'failed');
    await webview.send({ type: 'retrySave', id });
    await until(() => last()?.saveStatus === 'retryFailed', 'continued failure');
    blocked = false;
    await webview.send({ type: 'retrySave', id });
    await until(() => !last()?.saveStatus && last()?.history.some((e) => e.id === id && !e.unsaved), 'warning cleared');
    const saved = await new ConversationStore(context).load(id);
    assert.equal(saved?.messages.filter((m) => m.role === 'user').length, 1);
    assert.equal(saved?.messages.filter((m) => m.role === 'agent' && m.status === 'done').length, 1);
  } finally {
    vscode.workspace.fs.writeFile = write;
    dispose();
  }
});

test('extension host: chat, mentions, brainstorm, review, persistence', async () => {
  const { root, webview, last, dispose } = startHost();
  // Codex logs its own context count in the thread's rollout file (the recorded thread's id).
  const d = new Date();
  const day = join(process.env.CODEX_HOME!, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  mkdirSync(day, { recursive: true });
  const count = { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 29_102 }, model_context_window: 258_400 } } };
  writeFileSync(join(day, 'rollout-2026-12-08T10-00-00-01a1502b-9ce9-7d01-a3bb-7f8d2eb6efaa.jsonl'), JSON.stringify(count) + '\n');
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
  // Each session keeps its latest context figure.
  assert.deepEqual(conv.sessions.claude?.context, { used: 31027, estimated: true, limit: 1_000_000 });
  assert.deepEqual(conv.sessions.gemini?.context, { used: 11976, estimated: true });
  assert.deepEqual(conv.sessions.codex?.context, { used: 29_102, limit: 258_400 });
  await until(() => (last()?.history.length === 1 ? last() : undefined), 'saved to history');
  assert.equal(readdirSync(join(root, 'workspace', 'conversations')).length, 1);

  // File references open in the editor.
  webview.send({ type: 'openFile', path: 'package.json:3' });
  await until(() => vscode.mock.opened.length > 0 || vscode.mock.warnings.length > 0, 'openFile handled');

  // "Copy Link": a file as the absolute path it opens, with its line, from a link or a file reference; a web address,
  // or a file that isn't there, as written.
  mkdirSync(join(vscode.mock.workspaceDir, 'docs'));
  writeFileSync(join(vscode.mock.workspaceDir, 'docs', '設計 稿.md'), '');
  const design = join(vscode.mock.workspaceDir, 'docs', '設計 稿.md');
  const copied: string[] = [];
  for (const [link, linkKind] of [
    ['docs/%E8%A8%AD%E8%A8%88%20%E7%A8%BF.md#L12', 'link'],
    ['docs/設計 稿.md:3-8', 'file'],
    [`${design}:5`, 'file'],
    ['https://example.com/a?b=1#top', 'link'],
    ['docs/missing.md#L2', 'link'],
  ]) {
    await vscode.mock.commands.get('harness.copyLink')!({ webviewSection: 'link', link, linkKind });
    copied.push(vscode.mock.clipboard);
  }
  assert.deepEqual(copied, [`${design}:12`, `${design}:3-8`, `${design}:5`, 'https://example.com/a?b=1#top', 'docs/missing.md:2']);

  // New chat, then reopen the saved one.
  webview.send({ type: 'newChat' });
  await until(() => (last()?.conversation.messages.length === 0 ? last() : undefined), 'new chat');
  webview.send({ type: 'openChat', id: conv.id });
  const reopened = await until(() => (last()?.conversation.id === conv.id ? last() : undefined), 'reopened chat');
  assert.deepEqual(reopened.conversation.sessions.claude?.context, conv.sessions.claude?.context, 'saved with the chat');

  dispose();
});

test('image previews: an untrusted workspace returns an empty answer even for an existing local image', async () => {
  const { webview, dispose } = startHost();
  try {
    writeFileSync(join(vscode.mock.workspaceDir, 'test.png'), 'image bytes');
    for (const trusted of [false, true]) {
      vscode.mock.trusted = trusted;
      webview.posted.length = 0;
      webview.send({ type: 'preview', chat: '', paths: ['test.png'] });
      const reply = await until(() => webview.posted.find(m => m.type === 'previews'), 'preview answer');
      assert.equal(reply.items[0].data, trusted ? 'data:image/png;base64,aW1hZ2UgYnl0ZXM=' : '');
    }
  } finally {
    vscode.mock.trusted = true;
    dispose();
  }
});

test('links in replies: a markdown link or reference to a project file opens it, Chinese names and line ranges included', async () => {
  const { webview, dispose } = startHost();
  const file = join(vscode.mock.workspaceDir, 'docs', '角色 設定.md');
  mkdirSync(join(vscode.mock.workspaceDir, 'docs'));
  writeFileSync(file, 'a\nb\nc\n');
  const opens = async (msg: { type: 'openLink'; url: string } | { type: 'openFile'; path: string }) => {
    vscode.mock.opened.length = 0;
    webview.send(msg);
    return until(() => vscode.mock.opened[0], `opened: ${JSON.stringify(msg)}`);
  };

  // markdown-it hands the link over percent-encoded; a #L anchor picks the line.
  let opened = await opens({ type: 'openLink', url: encodeURI('docs/角色 設定.md') + '#L3' });
  assert.equal(opened.path, file);
  assert.equal(opened.selection?.startLine, 2);

  // A reference to a range opens at its first line.
  opened = await opens({ type: 'openFile', path: 'docs/角色 設定.md:2-3' });
  assert.equal(opened.path, file);
  assert.equal(opened.selection?.startLine, 1);

  // VS Code opens web and mail addresses from the panel after asking about the site: opened here too, they opened twice.
  vscode.mock.external.length = 0;
  webview.send({ type: 'openLink', url: 'mailto:someone@example.com' });
  webview.send({ type: 'openLink', url: 'https://example.com/a' });
  opened = await opens({ type: 'openLink', url: 'docs/角色 設定.md' });
  assert.equal(opened.path, file);
  assert.deepEqual(vscode.mock.external, []);

  dispose();
});

test('shortened paths: one search for repeated clicks, a choice between several, pictures without a clue, new files noticed (P01S33)', async () => {
  const { last, webview, dispose } = startHost();
  const at = (...path: string[]) => join(vscode.mock.workspaceDir, ...path);
  const put = (...path: string[]) => {
    mkdirSync(dirname(at(...path)), { recursive: true });
    writeFileSync(at(...path), 'x');
    return at(...path);
  };
  const { mock } = vscode;
  const created = (path: string) => mock.onCreate.forEach((fn) => fn(vscode.Uri.file(path)));
  Object.assign(mock, { searches: [], picks: [], opened: [], warnings: [], progress: [], quickPick: undefined });
  try {
    webview.send({ type: 'ready' });
    const chat = (await until(() => last(), 'state')).conversation.id;
    const first = put('甲', '說明.md');
    let files = [first];
    let let_go = () => {};
    mock.search = () => new Promise((resolve) => (let_go = () => resolve(files)));

    // Clicked twice while it is looked for, and once more after: one search, and it says so once it takes a while.
    webview.send({ type: 'openFile', path: '說明.md:2' });
    webview.send({ type: 'openFile', path: '說明.md:2' });
    await until(() => mock.searches.length, 'the search started');
    webview.send({ type: 'preview', chat, paths: ['later.png'] });
    await until(() => mock.progress.length, 'says it is searching');
    assert.deepEqual(mock.searches, ['**/說明.md'], 'a picture waits its turn');
    let_go();
    await until(() => mock.opened.length === 1, 'opened');
    await until(() => mock.searches.length === 2, 'then the picture');
    let_go();
    assert.deepEqual([mock.opened[0].path, mock.opened[0].selection?.startLine], [first, 1]);
    webview.send({ type: 'openFile', path: '說明.md' });
    await until(() => mock.opened.length === 2, 'opened again');
    assert.deepEqual([mock.searches, mock.progress.length], [['**/說明.md', '**/later.png'], 1]);

    // The user adds a second one: the choice shows both, and closing it opens nothing.
    const second = put('乙', '說明.md');
    files = [first, second];
    mock.search = () => files;
    created(at('other.txt'));
    webview.send({ type: 'openFile', path: '說明.md' });
    await until(() => mock.opened.length === 3, 'another file changes nothing');
    created(second);
    webview.send({ type: 'openFile', path: '說明.md' });
    await until(() => mock.picks.length === 1, 'asked');
    assert.deepEqual(mock.picks[0].sort(), ['乙/說明.md', '甲/說明.md']);
    mock.quickPick = '乙/說明.md';
    webview.send({ type: 'openFile', path: '說明.md' });
    await until(() => mock.opened.length === 4, 'the one chosen');
    assert.equal(mock.opened[3].path, second);
    mock.quickPick = undefined;
    mock.clipboard = 'before';
    await mock.commands.get('harness.copyLink')!({ link: '說明.md', linkKind: 'file', chat });
    assert.equal(mock.clipboard, 'before', 'backing out copies nothing');

    // Cancelled while a picture is searched for: no file, no word that it is missing, and the next click is not cancelled too.
    const third = put('丙', '下一個.md');
    let done = () => {};
    mock.search = (glob) => (glob.includes('busy') ? new Promise((resolve) => (done = () => resolve([]))) : [third]);
    const busy = mock.searches.length;
    webview.send({ type: 'preview', chat, paths: ['busy.png'] });
    await until(() => mock.searches.length > busy, 'busy');
    mock.progress.length = 0;
    webview.send({ type: 'openFile', path: '沒有.md' });
    await until(() => mock.progress.length, 'searching');
    mock.cancelProgress!();
    await new Promise((r) => setTimeout(r, 50));
    webview.send({ type: 'openFile', path: '下一個.md' });
    await new Promise((r) => setTimeout(r, 50));
    done();
    await until(() => mock.opened.length === 5, 'the next one opens');
    assert.deepEqual([mock.warnings, mock.opened[4].path], [[], third]);

    // A folder the chat named before it was there says which of two new files is meant.
    mock.search = undefined;
    webview.send({ type: 'send', text: '@claude 會放在 `丁/`', prefs: last()!.prefs });
    await until(() => last()!.conversation.messages.length > 1 && !last()!.running, 'answered');
    webview.send({ type: 'openFile', path: '新的.md' });
    await until(() => mock.warnings.length === 1, 'not there yet');
    const [meant, other] = [put('丁', '新的.md'), put('戊', '新的.md')];
    mock.search = () => [other, meant];
    mock.picks.length = 0;
    [meant, other].forEach(created);
    webview.send({ type: 'openFile', path: '新的.md' });
    await until(() => mock.opened.length === 6 || mock.picks.length, 'opened without asking');
    assert.equal(mock.opened[5]?.path, meant);
  } finally {
    mock.search = undefined;
    dispose();
  }
});

test('pictures by a shortened path: those in place first, the rest in one search, none when several fit (P01S33)', async () => {
  const { last, webview, dispose } = startHost();
  const { mock } = vscode;
  const at = (...path: string[]) => join(mock.workspaceDir, ...path);
  for (const path of ['root.png', 'art/cover.png', 'a/two.png', 'b/two.png']) {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), 'x');
  }
  mock.searches.length = 0;
  mock.search = () => ['art/cover.png', 'a/two.png', 'b/two.png'].map((path) => at(path));
  try {
    webview.send({ type: 'ready' });
    const chat = (await until(() => last(), 'state')).conversation.id;
    const gone = Array.from({ length: 20 }, (_, i) => `gone-${i}.png`);
    webview.posted.length = 0;
    for (const path of [...gone, 'cover.png', 'two.png', 'root.png']) webview.send({ type: 'preview', chat, paths: [path] });
    const items = () => webview.posted.filter((m) => m.type === 'previews').flatMap((m) => m.items);
    await until(() => new Set(items().map((i) => i.path)).size === 23, 'every path answered without waiting for a search');
    assert.deepEqual([items().filter((i) => i.data).map((i) => i.file), mock.searches.length], [['root.png'], 0]);
    const found = await until(() => items().find((i) => i.path === 'cover.png' && i.data), 'found later');
    assert.equal(found.file, 'art/cover.png');
    assert.equal(mock.searches.length, 1);
    const answers = (path: string) => webview.posted.filter((m) => m.type === 'previews' && m.items[0].path === path).map((m) => [!!m.pending, !!m.items[0].data]);
    await until(() => answers('two.png').length === 2, 'a last answer for each');
    assert.deepEqual([answers('cover.png'), answers('two.png')], [[[true, false], [false, true]], [[true, false], [false, false]]], 'two of that name: neither');
    webview.send({ type: 'lookMedia', chat, path: 'gone.mp3' });
    webview.send({ type: 'preview', chat, paths: ['gone-1.png'] });
    await until(() => mock.searches.length === 2, 'only what was not looked for yet');
    assert.equal(mock.searches[1], '**/gone.mp3');
    // Only the first folder is searched unasked, and a share a search led to is not read.
    assert.deepEqual(new Set(mock.searchedIn.slice(-2)), new Set(['test-project']));
    mock.search = () => ['\\\\host\\share\\far.png', '\\\\host\\share\\far.mp3'];
    webview.posted.length = 0;
    webview.send({ type: 'preview', chat, paths: ['far.png'] });
    webview.send({ type: 'lookMedia', chat, path: 'far.mp3' });
    const far = await until(() => (webview.posted.filter((m) => 'path' in m || m.type === 'previews').length === 4 ? webview.posted : undefined), 'two answers each');
    assert.deepEqual(far.flatMap((m) => (m.type === 'previews' ? [m.items[0].file ?? '-'] : m.type === 'mediaLook' ? [m.file ?? m.look] : [])).sort(), ['-', '-', 'missing', 'missing']);
    // A picture on screen is that file: once it is gone, a copy of its name elsewhere doesn't open.
    mock.search = () => [at('backup/art/cover.png')];
    mkdirSync(dirname(at('backup/art/cover.png')), { recursive: true });
    renameSync(at('art/cover.png'), at('backup/art/cover.png'));
    Object.assign(mock, { executed: [], warnings: [] });
    webview.send({ type: 'openFile', path: 'art/cover.png', exact: true });
    await until(() => mock.warnings.length === 1, 'said to be gone');
    assert.deepEqual(mock.executed, []);
    webview.send({ type: 'openFile', path: 'art/cover.png' });
    await until(() => mock.executed.length === 1, 'by its name it is found');
    // A chat this tab has left: whole paths still work, nothing is guessed from the one it shows now.
    webview.posted.length = 0;
    webview.send({ type: 'preview', chat: 'another', paths: ['cover.png'] });
    webview.send({ type: 'preview', chat: 'another', paths: ['root.png'] });
    await until(() => items().length === 2, 'answered');
    assert.deepEqual(items().map((i) => !!i.data).sort(), [false, true]);
  } finally {
    mock.search = undefined;
    dispose();
  }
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

/**
 * A stand-in OpenCode in a folder of its own: it answers --version, --help and its agent list (or fails it while
 * `broken` is in the folder) and logs every call, so a test can tell what was run.
 */
function standInOpenCode() {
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
  return { dir, bin, calls };
}

test('add member: finds OpenCode and its agents, saves only what the user confirms, leaves the first message to them (P01S11C01)', async () => {
  // Two copies on PATH; the second only says which it is.
  const { dir, bin, calls } = standInOpenCode();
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
    assert.deepEqual({ ...maid, path: undefined }, { id: 'maid', type: 'opencode', label: 'Maid', path: undefined, enabled: true, autoPick: true, cliAgents: { readonly: 'maid', auto: 'maid', full: 'maid' } });
    assert.deepEqual(shown[4].items, ['Save and enable, only when named', 'Save and enable', 'Save as disabled', 'Back', 'Cancel'], 'the built-in members already take unnamed messages');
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
    assert.ok(!('autoPick' in members()[3]));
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
    assert.deepEqual({ ...members()[4], path: undefined }, { id: 'helper', type: 'opencode', label: 'Helper', path: undefined, enabled: true, autoPick: true });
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

test('own team: without the built-in CLIs the panel starts from adding a member, who answers unnamed messages (P01S32C01)', async () => {
  const { dir, calls } = standInOpenCode();
  const m = vscode.mock;
  // No CLI of this machine is in reach: only the stand-in and Node are on PATH, and the home folder is empty.
  const names = ['PATH', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA'];
  const saved = names.map((name) => process.env[name]);
  const home = join(dir, 'home');
  mkdirSync(home);
  for (const name of names.slice(1)) process.env[name] = home;
  process.env.PATH = [dir, dirname(process.execPath), ...(process.platform === 'win32' ? [join(process.env.SystemRoot!, 'System32')] : [])].join(delimiter);
  const { webview, last, dispose } = startHost({
    'harness.language': 'en',
    'harness.agents.claude.path': undefined,
    'harness.agents.codex.path': undefined,
    'harness.agents.gemini.path': undefined,
  });
  const ids = () => last()!.agents.map((a) => a.id);
  const ran = () => readFileSync(calls, 'utf8').split('\n').filter((l) => l.startsWith('run')).length;
  const say = async (text: string) => {
    const before = last()!.conversation.messages.length;
    webview.send({ type: 'send', text, prefs: { mode: 'auto', profile: 'balanced', autonomy: 'readonly' } });
    await until(() => last()!.conversation.messages.length > before + 1 && !last()!.running, `${text}: over`);
    return last()!.conversation.messages.slice(before + 1);
  };
  try {
    webview.send({ type: 'ready' });
    await until(() => last()?.checking, 'still looking');
    assert.deepEqual(ids(), []);
    await until(() => !last()!.checking, 'looked');
    assert.deepEqual(ids(), [], 'members this computer never had are not listed');

    m.quickShown = [];
    m.quickInputs = ['OpenCode', 'OpenCode 2.4.5', 'maid', 'Maid', 'Save and enable'];
    webview.send({ type: 'command', command: 'addMember' });
    await until(() => last()!.agents.some((a) => a.id === 'maid' && a.installed), 'Maid joined');
    assert.equal(m.quickShown.at(-1)!.items?.[0], 'Save and enable', 'nobody else takes unnamed messages');
    assert.equal(last()!.agents[0].autoPick, true);
    assert.equal((await say('Which database fits?'))[0].agent, 'maid');
    assert.equal(ran(), 1);

    // Turned off from its menu: only that field changes, and nobody is called in its place.
    const entry = () => (m.settings['harness.extraAgents'] as any[])[0];
    const before = entry();
    webview.send({ type: 'setAutoPick', agent: 'maid', on: false });
    await until(() => last()!.agents[0].autoPick === false, 'off');
    assert.deepEqual(entry(), { ...before, autoPick: false });
    const replies = await say('And for a phone app?');
    assert.deepEqual(replies.map((x) => x.role), ['system']);
    assert.match(JSON.stringify(replies[0].parts), /wait to be named: Maid\./);
    assert.equal(ran(), 1);

    // Settings from before the choice existed: Maid answers as nobody else is there. Adding a second member by pressing
    // Enter all the way must not take that from her.
    const { autoPick: _, ...older } = entry();
    vscode.changeSetting('harness.extraAgents', [older]);
    await until(() => last()!.agents[0].autoPick === true && last()!.agents[0].installed, 'Maid stands in');
    m.quickShown = [];
    m.quickInputs = ['OpenCode', 'OpenCode 2.4.5', 'build', 'Build', 'Cancel'];
    webview.send({ type: 'command', command: 'addMember' });
    await until(() => m.quickInputs.length === 0, 'second wizard over');
    assert.equal(m.quickShown.at(-1)!.items?.[0], 'Save and enable, only when named');

    // Codex is installed later: checking again lists it, and it stays listed once it can't be found any more.
    const codex = join(dir, 'codex');
    writeFileSync(codex, "#!/usr/bin/env node\nconsole.log('codex-cli 1.0.0');\n");
    chmodSync(codex, 0o755);
    if (process.platform === 'win32') writeFileSync(`${codex}.cmd`, '@node "%~dp0codex" %*\r\n');
    webview.send({ type: 'command', command: 'refresh' });
    await until(() => last()!.agents.some((a) => a.id === 'codex' && a.installed), 'Codex found');
    assert.deepEqual(ids(), ['codex', 'maid']);
    rmSync(process.platform === 'win32' ? `${codex}.cmd` : codex);
    webview.send({ type: 'command', command: 'refresh' });
    await until(() => last()!.agents.some((a) => a.id === 'codex' && !a.installed), 'Codex gone, still listed');
  } finally {
    dispose();
    names.forEach((name, i) => (saved[i] === undefined ? delete process.env[name] : (process.env[name] = saved[i])));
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
    // The user goes by a title: the reports keep the one they had when written.
    webview.send({ type: 'look', agent: 'user', change: { title: '老闆' } });
    await until(() => last()?.looks?.user?.title === '老闆' || undefined, 'title saved');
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
    assert.equal(first.teamStatus?.who, '老闆');
    assert.deepEqual(first.plan?.map((t) => [t.id, t.status]), [['b1', 'done']]);
    assert.ok(!first.parts.some((p: any) => p.type === 'text' && p.text.includes('```team-')), 'blocks are hidden');
    assert.ok(msgs[5].subtitle?.startsWith('итерация 2 · 1/1'));
    assert.equal(msgs[5].replyTo, first.id);
    assert.equal(second.teamStatus?.status, 'done');
    assert.ok(msgs.slice(1).every((m) => m.goal === msgs[0].id));
    assert.ok(!s.conversation.messages.some((m) => m.role === 'system'), 'no stop notices');
  } finally {
    setLooks({});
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
    assert.ok(ready.agents.find((a) => a.id === 'gemini')!.models.includes('gemini-4-hydrogen-high'), 'configured models are offered');
    const prefs = { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: true, models: { gemini: 'gemini-4-neon-low' } };
    webview.send({ type: 'prefs', prefs });
    await until(() => (last()?.prefs.models?.gemini === 'gemini-4-neon-low' ? last() : undefined), 'pin echoed to the views');
    webview.send({ type: 'send', text: '@gemini критически важно: проверь архитектуру', prefs });
    const s = await until(() => (last()?.running === false && last()!.conversation.messages.some((m) => m.agent === 'gemini') ? last() : undefined), 'gemini answered');
    const answer = s.conversation.messages.find((m) => m.agent === 'gemini')!;
    assert.equal(answer.route?.tier, 'critical');
    assert.equal(answer.route?.model, 'gemini-4-neon-low');
    // A pinned family takes its level from the models the host offers.
    const family = { ...prefs, models: { gemini: 'gemini-4-hydrogen' }, efforts: { gemini: 'max' } };
    webview.send({ type: 'send', text: '@gemini again', prefs: family });
    const next = await until(() => last()!.conversation.messages.filter((m) => m.agent === 'gemini')[1], 'gemini asked again');
    assert.deepEqual([next.route?.model, next.route?.effort], ['gemini-4-hydrogen-high', 'high']);
    await until(() => (last()?.running === false ? last() : undefined), 'second answer');
  } finally {
    dispose();
  }
});

test('team look: the CEO renames an agent and gives it a picture; the chat and @mentions follow, the CLI stays', async () => {
  const { root, last, webview, dispose } = startHost();
  try {
    await until(() => last()?.agents.length, 'first state');
    // One change per message, back to back like a rename followed at once by a color: none undoes another.
    webview.send({ type: 'look', agent: 'codex', change: { name: 'GPT' } });
    webview.send({ type: 'look', agent: 'codex', change: { addAlias: '助手' } });
    webview.send({ type: 'look', agent: 'codex', change: { addAlias: 'Claude' } });
    webview.send({ type: 'look', agent: 'codex', change: { color: '#C586C0' } });
    let s = await until(() => (last()?.looks?.codex?.color ? last() : undefined), 'renamed');
    assert.equal(s.agents.find((a) => a.id === 'codex')?.label, 'GPT');
    // `Claude` already calls another agent, so it isn't kept.
    assert.deepEqual({ ...s.looks?.codex }, { name: 'GPT', aliases: ['助手'], color: '#c586c0' });

    // The picture is copied into Harness's storage: the original can go away.
    const picture = join(vscode.mock.workspaceDir, 'avatar.png');
    writeFileSync(picture, 'png');
    vscode.mock.openDialog = picture;
    webview.send({ type: 'pickAvatar', agent: 'codex' });
    s = await until(() => (last()?.looks?.codex?.avatar ? last() : undefined), 'picture set');
    // The webview gets a URI it may load (the mock's is file://).
    const kept = String(s.looks?.codex?.avatar).replace(/^file:\/\//, '');
    assert.match(kept, /avatars[\\/]codex-\d+\.png$/);
    assert.ok(existsSync(kept));
    assert.equal(s.looks?.codex?.name, 'GPT', 'the picture keeps the name');

    // Dropping the picture deletes Harness's copy; a reset brings back the CLI's name.
    webview.send({ type: 'resetLook', agent: 'codex', part: 'avatar' });
    s = await until(() => (last()?.looks?.codex && !last()!.looks!.codex!.avatar ? last() : undefined), 'picture dropped');
    assert.ok(!existsSync(kept));
    assert.equal(s.looks?.codex?.name, 'GPT');
    webview.send({ type: 'resetLook', agent: 'codex' });
    s = await until(() => (last()?.agents.find((a) => a.id === 'codex')?.label === 'Codex' ? last() : undefined), 'reset');
    assert.deepEqual({ ...s.looks?.codex }, {});

    // The user has a card too: a name agents can't take, and a picture of their own.
    webview.send({ type: 'look', agent: 'user', change: { name: 'A', addAlias: 'UserA' } });
    s = await until(() => (last()?.looks?.user?.name ? last() : undefined), 'user named');
    assert.deepEqual({ ...s.looks?.user }, { name: 'A' });
    webview.send({ type: 'pickAvatar', agent: 'user' });
    s = await until(() => (last()?.looks?.user?.avatar ? last() : undefined), 'user picture');
    assert.match(String(s.looks?.user?.avatar), /avatars[\\/]user-\d+\.png$/);
    webview.send({ type: 'look', agent: 'codex', change: { name: 'A' } });
    webview.send({ type: 'look', agent: 'codex', change: { color: '#e06c75' } });
    s = await until(() => (last()?.looks?.codex?.color ? last() : undefined), 'codex colored');
    assert.equal(s.looks?.codex?.name, undefined, "an agent can't take the user's name");

    // Every window shares one file: when another window writes it, this one follows.
    writeFileSync(join(root, 'global', 'looks.json'), JSON.stringify({ gemini: { name: 'Nova' } }));
    s = await until(() => (last()?.agents.find((a) => a.id === 'gemini')?.label === 'Nova' ? last() : undefined), 'another window');
    assert.equal(s.looks?.gemini?.name, 'Nova');
  } finally {
    vscode.mock.openDialog = undefined;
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
    await m.commands.get('harness.newTab')!();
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
    for (const field of ['schemaVersion', 'id', 'label', 'command', 'args', 'agentDiscovery', 'envNames', 'versionArgs', 'restricted']) assert.ok(kimi.includes(`"${field}"`), field);
    for (const check of ['Version and connection', 'Read only', 'Resuming a session', 'Edits', 'Full access', 'Stopping']) assert.ok(kimi.includes(`| ${check} |`), check);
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

test('CLI detectors: tier-three onboarding comes from the installed guide and tier-two directory entries cannot register a member', async (ctx) => {
  const bin = mkdtempSync(join(tmpdir(), 'harness-catalogue-'));
  const oldPath = process.env.PATH;
  const log = join(bin, 'calls');
  writeFileSync(log, '');
  for (const name of ['aider', 'qwen', 'vibe']) {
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
  mkdirSync(join(m.workspaceDir, '.vibe', 'agents'), { recursive: true });
  writeFileSync(join(m.workspaceDir, '.vibe', 'agents', 'worker.toml'), 'name = "Local Worker"\ndescription = "reads files"\n');
  webview.send({ type: 'ready' });
  m.quickInputs = ['Aider', 'Copy onboarding instructions'];
  await m.commands.get('harness.addMember')!();
  assert.deepEqual(m.quickInputs, []);
  assert.match(m.clipboard, /Onboarding Aider to Harness/);
  const trusted = m.trusted;
  try {
    m.trusted = false;
    m.quickInputs = ['Mistral Vibe', shown => {
      assert.ok(!shown.items?.includes('Local Worker'), 'restricted mode ignores project definitions');
      return '✕';
    }];
    await m.commands.get('harness.addMember')!();
    assert.deepEqual(m.quickInputs, []);
  } finally {
    m.trusted = trusted;
  }
  // Vibe's protocol server is a program of its own, not here: it can't join, and says so.
  m.quickInputs = [
    'Mistral Vibe',
    (shown) => {
      assert.ok(shown.items?.includes('Local Worker'), JSON.stringify(shown));
      assert.ok(!shown.items?.some((item) => /save/i.test(item)));
      assert.match(shown.placeholder!, /vibe-acp isn’t in the same folder/);
      return '✕';
    },
  ];
  await m.commands.get('harness.addMember')!();
  assert.deepEqual(m.quickInputs, []);
  // One with a descriptor is checked first: until it has been, there is nothing to save.
  m.quickInputs = [
    'Qwen Code',
    (shown) => {
      assert.deepEqual(shown.items, ['Start the check', 'Open the bridge guide', 'Ask a member to call this CLI', 'Copy onboarding instructions']);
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

test('add member: a CLI with a descriptor joins after its check, works with what passed, and is checked again when it changes (P01S32C02)', async () => {
  const cli = acpStandIn({ asks: 'never', resumes: 'none' });
  const { root, webview, last, dispose, context } = startHost({ 'harness.language': 'en', 'harness.extraAgents': [], 'harness.agents.claude.enabled': false, 'harness.agents.codex.enabled': false, 'harness.agents.gemini.enabled': false });
  const s = i18n().descriptors;
  const m = vscode.mock;
  const dir = join(root, 'global', 'cli-descriptors');
  mkdirSync(dir, { recursive: true });
  const mine = { schemaVersion: 1, id: 'my-cli', label: 'My CLI', command: cli.bin, args: ['acp'], envNames: [], restricted: { mode: 'ask', args: ['--own-rules-only'] } };
  const write = (d: object) => writeFileSync(join(dir, 'mine.json'), JSON.stringify(d));
  write(mine);
  writeFileSync(join(dir, 'broken.json'), '{');
  // Never loaded from the project, trusted or not.
  mkdirSync(join(m.workspaceDir, 'cli-descriptors'));
  writeFileSync(join(m.workspaceDir, 'cli-descriptors', 'theirs.json'), JSON.stringify({ ...mine, id: 'theirs', label: 'Theirs' }));
  const members = () => m.settings['harness.extraAgents'] as any[];
  const wizard = async (answers: typeof m.quickInputs) => {
    m.quickShown = [];
    m.quickInputs = [...answers];
    await webview.send({ type: 'command', command: 'addMember' });
    assert.deepEqual([m.quickInputs, m.warnings], [[], []], JSON.stringify(m.quickShown));
    return m.quickShown;
  };
  const card = () => last()!.agents.find((a) => a.id === 'mine');
  const talk = async (text: string) => {
    const before = last()!.conversation.messages.length;
    webview.send({ type: 'send', text, prefs: last()!.prefs });
    await until(() => last()!.conversation.messages.length > before && !last()!.running, text, 30_000);
    return last()!.conversation.messages.at(-1)!;
  };
  const prompts = () => cli.log().filter((x) => x.method === 'session/prompt').map((x) => x.params.prompt[0].text as string);
  m.warnings = [];
  try {
    webview.send({ type: 'ready' });
    await until(() => last(), 'first state');

    // Left while it runs: nothing is kept. Then all of it, and the chat changes to an access it can work with.
    let shown = await wizard(['My CLI', s.start, '←', '✕']);
    assert.ok(shown[0].items!.includes('broken.json') && !shown[0].items!.includes('Theirs'));
    assert.deepEqual([members(), existsSync(join(root, 'global', 'cli-checks.json'))], [[], false]);
    shown = await wizard(['My CLI', s.start, '…', s.next, 'Mine', 'Save and enable', s.change('Full access')]);
    const found = shown[3];
    assert.equal(found.placeholder, s.passed('My CLI'));
    assert.deepEqual(found.items!.map((i) => i.replace(/^\$\((.+?)\) /, '$1: ')), [s.next, s.again, 'error: Read only', 'circle-slash: Goes on with a session', 'error: Edits', 'pass: Full access', 'pass: Stops when told']);
    assert.deepEqual(members(), [{ id: 'mine', type: 'acp', cli: 'my-cli', label: 'Mine', enabled: true, autoPick: true }], 'found by its command: no path');
    await until(() => last()!.prefs.autonomy === 'full' && card()?.cliAccess?.access, 'the card');
    assert.notEqual(context.globalState.get('harness.prefs')?.autonomy, 'full', 'for this chat only: a new one starts from what it did');
    assert.deepEqual(card()!.barred, { readonly: s.neverAsked, auto: s.neverAsked });
    assert.deepEqual([card()!.cliAccess!.resumes, card()!.cliAccess!.calls, card()!.models], [false, 7, ['small', 'large']]);

    // It can't go on with a session: each turn starts one and is told the chat, its own words too.
    const from = prompts().length;
    assert.equal((await talk('My cat is called Miso.')).status, 'done');
    assert.equal((await talk('What is my cat called?')).status, 'done');
    const [, second] = prompts().slice(from);
    assert.ok(second.includes('My cat is called Miso.') && second.includes('Hello from the stand-in.'), second);
    assert.deepEqual(cli.log().filter((x) => x.method === 'session/load'), []);

    // The CLI was updated: nothing is sent to it before it has been checked again, from the message itself.
    cli.ways({ version: '2.0.0' });
    const late = await talk('And my dog?');
    assert.deepEqual([late.status, late.recheck, prompts().length], ['error', [{ agent: 'mine', calls: 7 }], from + 2]);
    await until(() => card()!.cliAccess!.stale, 'told on the card');
    assert.equal(card()!.cliAccess!.stale, s.newVersion('1.0.0', '2.0.0'));
    const refused = await talk('And my dog?');
    assert.deepEqual(refused.recheck, [{ agent: 'mine', calls: 7 }]);
    webview.send({ type: 'recheck', agent: 'mine' });
    await until(() => card()!.cliAccess!.checking, 'checking');
    await until(() => !card()!.cliAccess!.checking && card()!.cliAccess!.access, 'checked again', 60_000);
    assert.deepEqual([card()!.barred, card()!.cliAccess!.resumes], [{}, true]);
    assert.equal(m.infos.at(-1), s.checked('Mine', ['Read only', 'Edits', 'Full access']));
    assert.equal((await talk('And my dog?')).status, 'done');

    // A second member on the same CLI needs no check of its own; another start does.
    shown = await wizard(['My CLI', s.next, 'Other', 'Save as disabled']);
    assert.equal(members()[1].label, 'Other');
    write({ ...mine, args: ['acp', '--fast'] });
    webview.send({ type: 'command', command: 'refresh' });
    await until(() => card()!.cliAccess!.stale === s.changed, 'another start');
    assert.deepEqual(Object.keys(card()!.barred!), ['readonly', 'auto', 'full']);

    // Added from a brainstorm, whose access is every chat's: the user is told where it is, and nothing is changed for them.
    cli.ways({ asks: 'never' });
    webview.send({ type: 'prefs', prefs: { ...last()!.prefs, mode: 'brainstorm', autonomy: 'auto' }, picked: 'mode' });
    await wizard(['My CLI', s.start, '…', s.next, 'Talker', 'Save and enable']);
    assert.equal(m.infos.at(-1), s.talkAccess('Talker', 'Read only', ['Full access']));
    assert.deepEqual([last()!.prefs.autonomy, last()!.discussionAutonomy], ['auto', 'readonly']);
    rmSync(join(dir, 'mine.json'));
    webview.send({ type: 'command', command: 'refresh' });
    await until(() => card()!.error === s.missing('my-cli'), 'its descriptor is gone');
    assert.equal(card()!.cliAccess!.calls, undefined, 'nothing to check');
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
  // Node stand-ins, so the test runs on Windows too (each with a .cmd next to it there).
  const standIn = (file: string, body: string) => {
    writeFileSync(file, `const fs = require('fs');\nconst args = process.argv.slice(2);\nconst say = (o) => console.log(JSON.stringify(o));\n${body}`);
    chmodSync(file, 0o755);
    if (process.platform === 'win32') writeFileSync(`${file}.cmd`, `@node "%~dp0${basename(file)}" %*\r\n`);
  };
  const next = (counter: string, prefix: string) =>
    `(() => { const f = ${JSON.stringify(join(dir, counter))}; const n = (fs.existsSync(f) ? +fs.readFileSync(f, 'utf8') : 0) + 1; fs.writeFileSync(f, String(n)); return '${prefix}' + n; })()`;
  standIn(
    claude,
    `if (args[0] === '--version') { console.log('9.9.9-fake'); process.exit(0); }
if (args[0] === '-p' && args[1] === '/usage') process.exit(0);
let buf = '';
let done = false;
const handle = (input) => {
  if (done) return;
  done = true;
  process.stdin.destroy();
  let msg;
  try { msg = JSON.parse(input); } catch {}
  if (msg && msg.type === 'control_request') {
    const list = fs.existsSync(${JSON.stringify(join(dir, 'no-greet'))}) ? ${commands(false)} : ${commands(true)};
    return say(list);
  }
  // A turn's prompt comes as a stream-json user message; /compact as plain text.
  const prompt = msg && msg.type === 'user' ? msg.message.content.map((c) => c.text).join('') : input;
  fs.appendFileSync(${JSON.stringify(log)}, 'claude ' + args.join(' ').split('\\n').join('|') + '\\t' + prompt.split('\\n').join('|') + '\\n');
  const r = args.indexOf('--resume');
  const sid = r >= 0 ? args[r + 1] : ${next('claude-n', 'claude-s')};
  if (prompt.startsWith('/compact')) {
    say({ type: 'system', subtype: 'status', status: null, compact_result: 'success', session_id: sid });
    say({ type: 'system', subtype: 'compact_boundary', session_id: sid, compact_metadata: { pre_tokens: 61629, post_tokens: 27283 } });
    say({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: '', session_id: sid });
  } else {
    say({ type: 'system', subtype: 'init', session_id: sid });
    say({ type: 'assistant', session_id: sid, message: { id: 'm-' + sid, model: 'claude-fake', role: 'assistant', content: [{ type: 'text', text: 'OK ' + sid }], usage: { input_tokens: 40000, output_tokens: 10 } } });
    say({ type: 'result', subtype: 'success', is_error: false, result: 'OK ' + sid, session_id: sid, modelUsage: { 'claude-fake': { contextWindow: 200000 } } });
  }
};
process.stdin.on('data', (d) => {
  buf += d;
  if (buf.includes('\\n')) handle(buf.slice(0, buf.indexOf('\\n')));
});
process.stdin.on('end', () => handle(buf));
`,
  );
  standIn(
    codex,
    `if (args[0] === '--version') { console.log('9.9.9-fake'); process.exit(0); }
if (args[0] === 'app-server') {
  const threads = new Map();
  require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const m = JSON.parse(line);
    const p = m.params || {};
    if (m.method === 'initialize') return say({ id: m.id, result: {} });
    // Turns: logged like the exec runs before them (resume, sandbox, the prompt's last line).
    if (m.method === 'thread/start' || m.method === 'thread/resume') {
      const tid = m.method === 'thread/resume' ? p.threadId : ${next('codex-n', 'codex-t')};
      threads.set(tid, m.method === 'thread/resume');
      if (m.method === 'thread/resume') fs.writeFileSync(${JSON.stringify(join(dir, 'codex-rules'))}, p.developerInstructions || '');
      return say({ id: m.id, result: { thread: { id: tid } } });
    }
    if (m.method === 'turn/start') {
      const tid = p.threadId;
      const sandbox = { readOnly: 'read-only', workspaceWrite: 'workspace-write', dangerFullAccess: 'danger-full-access' }[p.sandboxPolicy.type];
      const lines = p.input.map((x) => x.text).join('\\n').replace(/\\n+$/, '').split('\\n');
      fs.appendFileSync(${JSON.stringify(log)}, 'codex exec ' + (threads.get(tid) ? 'resume ' + tid + ' ' : '') + '-c sandbox_mode="' + sandbox + '"\\t' + lines[lines.length - 1] + '\\n');
      say({ id: m.id, result: { turn: { id: 'u-' + tid, status: 'inProgress' } } });
      // Publish the ID before item events even when stdout delivers the whole turn in one read.
      say({ method: 'turn/started', params: { threadId: tid, turn: { id: 'u-' + tid, status: 'inProgress' } } });
      say({ method: 'item/completed', params: { threadId: tid, turnId: 'u-' + tid, item: { type: 'agentMessage', id: 'm', text: 'OK ' + tid } } });
      const u = { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 };
      say({ method: 'thread/tokenUsage/updated', params: { threadId: tid, turnId: 'u-' + tid, tokenUsage: { total: u, last: u } } });
      return say({ method: 'turn/completed', params: { threadId: tid, turn: { id: 'u-' + tid, status: 'completed', error: null } } });
    }
    if (line.includes('"account/rateLimits/read"')) process.exit(0);
    if (m.method === 'config/read') return say({ id: m.id, result: { config: {} } });
    if (line.includes('"skills/list"')) say({ id: 2, result: { data: [{ cwd: 'p', errors: [], skills: [{ name: 'agents-echo', description: 'Echo', enabled: true }, { name: 'off', description: 'x', enabled: false }] }] } });
    if (line.includes('"thread/compact/start"')) {
      const tid = JSON.parse(line).params.threadId;
      fs.appendFileSync(${JSON.stringify(log)}, 'codex compact\\t' + tid + '\\n');
      say({ id: 3, result: {} });
      say({ method: 'item/completed', params: { threadId: tid, item: { type: 'contextCompaction', id: 'i1' } } });
      say({ method: 'turn/completed', params: { threadId: tid, turn: { id: 't1', status: 'completed', error: null } } });
    }
  });
  return;
}
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const lines = input.replace(/\\n+$/, '').split('\\n');
  fs.appendFileSync(${JSON.stringify(log)}, 'codex ' + args.join(' ') + '\\t' + lines[lines.length - 1] + '\\n');
  const tid = args[1] === 'resume' ? args[2] : ${next('codex-n', 'codex-t')};
  say({ type: 'thread.started', thread_id: tid });
  say({ type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'OK ' + tid } });
  say({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } });
});
`,
  );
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
    assert.deepEqual(last()!.agents.filter((a) => a.commands).map((a) => a.id), ['claude', 'codex', 'gemini']);

    // The menu: each member's own list, for the access asked with (P01S16C02 D0).
    webview.send({ type: 'listCommands', agent: 'claude', autonomy: 'auto' });
    webview.send({ type: 'listCommands', agent: 'codex', autonomy: 'auto' });
    const lists = await until(() => {
      const got = webview.posted.filter((m) => m.type === 'commands');
      return got.length >= 2 ? got : undefined;
    }, 'command lists');
    const names = (agent: string) => lists.find((m) => m.agent === agent).commands.map((c: any) => `${c.name}:${c.kind}`);
    assert.deepEqual(lists.map((m) => m.autonomy), ['auto', 'auto']);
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
    assert.match(compacted[0], new RegExp(`^claude .*--resume ${a.sessions.claude!.id}\\b.* --append-system-prompt .*<!-- next: … -->.*\\t/compact keep the to-dos$`));
    assert.equal(compacted[1], `codex compact\t${a.sessions.codex!.id}`);
    assert.match(readFileSync(join(dir, 'codex-rules'), 'utf8'), /<!-- next: … -->/, 'a compacted thread keeps the team\'s rules (P01S22)');
    const replies = last()!.conversation.messages.filter((m) => m.command?.startsWith('/compact'));
    assert.deepEqual(replies.map((m) => [m.agent, m.status, m.parts.map((p: any) => p.text).join('')]), [
      ['claude', 'done', 'Context compacted: 61.6k → 27.3k tokens.'],
      ['codex', 'done', 'Context compacted.'],
    ]);
    // A's member card shows Claude's size after compacting, against the window it knew; Codex reports none, so its
    // card keeps what it had.
    assert.deepEqual(b.sessions.claude!.context, { used: 40010, estimated: true, limit: 200000 });
    assert.deepEqual(last()!.conversation.sessions.claude!.context, { used: 27283, limit: 200000 });
    assert.deepEqual(last()!.conversation.sessions.codex!.context, a.sessions.codex!.context);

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
    assert.doesNotMatch(greet, /Bash\(/, 'a shell rule would let options that write through (P01S26)');
    assert.match(greet, /--resume \S+ --append-system-prompt Your name in this chat is Claude.*<!-- next: … -->/, 'a resumed session is given the rules as well (P01S22)');
    assert.match(greet, /\t\/greet world$/, 'no read-only hint appended to the arguments');
    assert.match(skill, /sandbox_mode="?read-only"?/);
    assert.match(skill, /\t\$agents-echo$/);

    // B was never compacted, and its member cards didn't move; a chat with no sessions can't be compacted.
    assert.ok(!calls().some((l) => l.includes(b.sessions.claude!.id) || l.includes(b.sessions.codex!.id)));
    webview.send({ type: 'openChat', id: b.id });
    await until(() => last()!.conversation.id === b.id, 'chat B open');
    assert.deepEqual(last()!.conversation.sessions.claude!.context, b.sessions.claude!.context);
    assert.deepEqual(last()!.conversation.sessions.codex!.context, b.sessions.codex!.context);
    webview.send({ type: 'newChat' });
    await until(() => last()!.conversation.id !== b.id && !last()!.conversation.messages.length, 'chat C open');
    command('claude', 'compact');
    await settle(1);
    assert.match(last()!.conversation.messages[1].error!, /Claude has no session in this chat yet/);
    assert.equal(calls().length, quiet + 2);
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

const numberTest = process.platform === 'win32' || process.platform === 'linux' ? test : test.skip;

function numberFixture(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'harness-numbers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const folder = join(dir, 'collab', 'v1');
  return { dir, primary: join(folder, 'numbers.json'), backup: join(folder, 'numbers.bak.json') };
}

numberTest('chat numbers: concurrent windows share one sequence', { timeout: 30_000 }, async (t) => {
  const { spawn } = await import('node:child_process');
  const worker = process.env.HARNESS_NUMBER_WORKER;
  const dir = worker || numberFixture(t).dir;
  const book = new ChatNumbers(dir, () => {});
  const batch = (who: string) => Promise.all(Array.from({ length: 40 }, (_, i) =>
    book.assign((i % 4 === 0 ? 'common' : who) + i)));
  // Run only this test in a fresh process. Both windows begin after the child has loaded the bundle.
  if (worker && process.send) {
    process.send('ready');
    await once(process, 'message');
    process.send(await batch('peer'));
    process.disconnect();
    return;
  }
  const child = spawn(process.execPath, ['--test-name-pattern=^chat numbers: concurrent', __filename], {
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, HARNESS_NUMBER_WORKER: dir },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let log = '';
  child.stdout!.on('data', data => { log += data; });
  child.stderr!.on('data', data => { log += data; });
  const exit = once(child, 'exit');
  const receive = () => Promise.race([once(child, 'message'), exit.then(() => [undefined])]);
  assert.equal((await receive())[0], 'ready', log);
  const result = receive();
  child.send('go');
  const local = await batch('local');
  const [other] = await result;
  assert.equal((await exit)[0], 0, log);
  assert.ok(Array.isArray(other) && other.length === 40, log);
  for (let i = 0; i < 40; i += 4) assert.equal(local[i], other[i]);
  const all = new Set([...local, ...other]);
  assert.deepEqual([...all].sort((a, b) => a - b), Array.from({ length: 70 }, (_, i) => i + 1));
  await book.refresh();
  assert.equal(book.get('peer1'), other[1]);
  assert.equal(await book.assign('next'), 71);
});

numberTest('chat numbers: refresh is read only, same ID coalesces and both copies survive a legacy save and deletion', async (t) => {
  const { SharedHistory } = await import('../host/sharedHistory');
  const { dir } = numberFixture(t);
  const history = new SharedHistory('project', 'profile', () => {}, dir);
  t.after(() => history.dispose());
  await history.init();
  const a = new ChatNumbers(history.dir, () => {});
  let changes = 0;
  const b = new ChatNumbers(history.dir, () => { changes++; });
  await b.refresh();
  assert.equal(existsSync(join(history.dir, 'collab')), false);
  assert.equal(await a.assign(''), undefined);
  assert.equal(await a.assign('../invalid'), undefined);
  const chat = Object.assign(newConversation(), { name: 'Saved', work: { name: 'Login', round: 1 } });
  // The old host rewrites the envelope from the chat plus its import list.
  const file = join(history.dir, chat.id + '.json');
  writeFileSync(file, JSON.stringify({ chat, imported: ['fixture'] }));
  assert.deepEqual(await Promise.all([a.assign(chat.id), a.assign(chat.id)]), [1, 1]);
  await b.refresh();
  await b.refresh();
  assert.equal(b.get(chat.id), 1);
  assert.equal(changes, 1);
  assert.equal(await history.use((await history.load(chat.id))!, async latest => {
    latest.archived = true;
    await history.prepare(latest)!();
  }), true);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { chat: { ...chat, archived: true }, imported: ['fixture'] });
  assert.deepEqual(history.entries().map(e => e.id), [chat.id]);
  assert.equal(history.problem, false);
  assert.equal(await new ChatNumbers(history.dir, () => {}).assign(chat.id), 1);
  assert.equal(await history.remove(chat.id), true);
  assert.equal(await b.assign('after-delete'), 2);
  assert.equal(await b.assign('__proto__'), 3);
  await a.refresh();
  assert.equal(a.get('__proto__'), 3);
});

numberTest('chat numbers: a lone first write is reserved but not visible until confirmed', async (t) => {
  const { dir, primary, backup } = numberFixture(t);
  mkdirSync(dirname(primary), { recursive: true });
  writeFileSync(primary, JSON.stringify({ next: 2, numbers: { first: 1 } }));
  const reader = new ChatNumbers(dir, () => {});
  await reader.refresh();
  assert.equal(reader.get('first'), undefined);
  assert.equal(reader.broken, false);
  assert.equal(existsSync(backup), false);
  assert.equal(await new ChatNumbers(dir, () => {}).assign('second'), 2);
  await reader.refresh();
  assert.equal(reader.get('first'), 1);
  assert.equal(reader.get('second'), 2);
  assert.equal(readFileSync(primary, 'utf8'), readFileSync(backup, 'utf8'));
  // A restored older file alone must not put an already issued number back in circulation.
  writeFileSync(primary, JSON.stringify({ next: 2, numbers: { first: 1 } }));
  rmSync(backup);
  const cold = new ChatNumbers(dir, () => {});
  assert.equal(await cold.assign('third'), undefined);
  assert.equal(cold.broken, true);
});

numberTest('chat numbers: repair missing, malformed and divergent copies, including an interrupted write', async (t) => {
  const { dir, primary, backup } = numberFixture(t);
  const a = new ChatNumbers(dir, () => {});
  assert.equal(await a.assign('a'), 1);
  const read = (path: string) => readFileSync(path, 'utf8');
  const first = read(primary);
  assert.equal(read(backup), first);
  rmSync(backup);
  await a.refresh();
  assert.equal(existsSync(backup), false);
  assert.equal(await a.assign('a'), 1);
  assert.equal(read(backup), first);
  for (const corrupted of ['{', 'null', '{"next":2,"numbers":[]}', '{"next":1,"numbers":{"a":1}}',
    '{"next":3,"numbers":{"a":1,"b":1}}', '{"next":2,"numbers":{"bad/id":1}}', '{"next":3,"numbers":{"a":1.5}}']) {
    writeFileSync(primary, corrupted);
    const other = new ChatNumbers(dir, () => {});
    await other.refresh();
    assert.equal(other.broken, false);
    assert.equal(other.get('a'), 1);
    assert.equal(read(primary), corrupted);
    assert.equal(await other.assign('a'), 1);
    assert.equal(read(primary), first);
  }
  for (const newer of [primary, backup]) {
    const id = newer === primary ? 'b' : 'd';
    const saved = JSON.parse(read(primary));
    const n = saved.next++;
    saved.numbers[id] = n;
    writeFileSync(newer, JSON.stringify(saved));
    const other = new ChatNumbers(dir, () => {});
    await other.refresh();
    assert.equal(other.get(id), undefined, 'do not display a number still missing from one copy');
    assert.equal(await other.assign(id + '2'), n + 1);
    assert.equal(other.get(id), n);
    assert.equal(read(primary), read(backup));
  }
  const saved = JSON.parse(read(primary));
  saved.numbers.other = saved.numbers.b;
  delete saved.numbers.b;
  writeFileSync(backup, JSON.stringify(saved));
  const tie = new ChatNumbers(dir, () => {});
  assert.equal(await tie.assign('b'), 2, 'equal next numbers prefer the primary');
  assert.equal(tie.get('other'), undefined);
  assert.equal(read(primary), read(backup));
});

numberTest('chat numbers: lost or broken copies stop allocation and preserve known IDs until recovery', async (t) => {
  const { dir, primary, backup } = numberFixture(t);
  let changes = 0;
  const book = new ChatNumbers(dir, () => { changes++; });
  assert.equal(await book.assign('first'), 1);
  const saved = readFileSync(primary, 'utf8');
  writeFileSync(primary, 'broken');
  writeFileSync(backup, '{}');
  await book.refresh();
  assert.equal(book.broken, true);
  assert.equal(book.get('first'), 1);
  assert.equal(await book.assign('second'), undefined);
  assert.equal(changes, 2);
  assert.equal(readFileSync(primary, 'utf8'), 'broken');
  assert.equal(readFileSync(backup, 'utf8'), '{}');
  rmSync(primary);
  rmSync(backup);
  const cold = new ChatNumbers(dir, () => {});
  assert.equal(await cold.assign('second'), undefined);
  assert.equal(cold.broken, true);
  assert.equal(existsSync(primary), false);
  writeFileSync(backup, saved);
  assert.equal(await book.assign('second'), 2);
  assert.equal(book.broken, false);
  assert.equal(changes, 3);
  await cold.refresh();
  assert.equal(cold.broken, false);
  assert.equal(cold.get('second'), 2);
});

numberTest('chat numbers: lock timeout and transient I/O failure never reset the book', async (t) => {
  const { acquire } = await import('../host/historyLock');
  const { dir, primary, backup } = numberFixture(t);
  const book = new ChatNumbers(dir, () => {}, 40);
  const release = await acquire(dir + '/collab/numbers');
  assert.ok(release);
  try { assert.equal(await book.assign('first'), undefined); }
  finally { release(); }
  assert.equal(await book.assign('first'), 1);
  const first = readFileSync(primary, 'utf8');
  rmSync(backup);
  mkdirSync(backup);
  await book.refresh();
  assert.equal(await book.assign('second'), undefined);
  assert.equal(book.broken, false);
  assert.equal(book.get('first'), 1);
  assert.equal(readFileSync(primary, 'utf8'), first);
  rmSync(backup, { recursive: true });
  assert.equal(await book.assign('second'), 2);
  assert.equal(readFileSync(primary, 'utf8'), readFileSync(backup, 'utf8'));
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

test('shared history: a save is listed without reading it back, also when it lands during a scan', async (t) => {
  if (process.platform !== 'win32' && process.platform !== 'linux') return t.skip();
  const { rm } = await import('node:fs/promises');
  const { SharedHistory } = await import('../host/sharedHistory');
  const { newConversation } = await import('../core/orchestrator');
  const root = mkdtempSync(join(tmpdir(), 'harness-own-save-'));
  const a = new SharedHistory('cwd', 'user', () => {}, root);
  const b = new SharedHistory('cwd', 'user', () => {}, root);
  t.after(async () => { a.dispose(); b.dispose(); await rm(root, { recursive: true, force: true }); });
  await Promise.all([a.init(), b.init()]);
  const chat = newConversation(), other = newConversation();
  const save = (h: typeof a, c: typeof chat, title: string) => h.use(c, async (c) => { c.title = title; await h.prepare(c)!(); });
  const reads = t.mock.method(a as any, 'record');
  await a.use(chat, async (c) => {
    c.title = 'mine';
    c.pinned = true;
    await a.prepare(c)!();
    c.title = 'not saved yet';
    const before = reads.mock.callCount();
    await until(() => a.entry(c.id)?.title === 'mine' && a.entry(c.id)?.pinned, 'the save in the list');
    assert.equal(reads.mock.callCount(), before);
    assert.equal(a.version(c.id), b.version(c.id) ?? (await b.refresh(), b.version(c.id)));

    // The scan is held at another window's chat while this one is saved again.
    let open!: () => void, held = false;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const real = (a as any).look.bind(a);
    const look = t.mock.method(a as any, 'look', async (id: string) => {
      const row = await real(id);
      if (id === c.id && !held) { held = true; await gate; }
      return row;
    });
    const scan = a.refresh();
    await until(() => held, 'the scan');
    c.title = 'during the scan';
    await a.prepare(c)!();
    open();
    await scan;
    await until(() => a.entry(c.id)?.title === 'during the scan', 'the newer save');
    look.mock.restore();
  });
  assert.equal(a.entry(chat.id)?.title, 'during the scan');
  await save(b, other, 'other');
  await save(b, (await b.load(chat.id))!, 'theirs');
  await until(() => a.entry(chat.id)?.title === 'theirs' && a.entry(other.id)?.title === 'other', 'what the other window saved');
  assert.equal((await a.newer(chat))?.title, 'theirs');
});

test('shared history: an event checks only the chats it names, and what no event tells is still found', async (t) => {
  if (process.platform !== 'win32' && process.platform !== 'linux') return t.skip();
  const { rm, writeFile } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
  const { SharedHistory } = await import('../host/sharedHistory');
  const { newConversation } = await import('../core/orchestrator');
  const root = mkdtempSync(join(tmpdir(), 'harness-touched-'));
  const a = new SharedHistory('cwd', 'user', () => {}, root);
  const b = new SharedHistory('cwd', 'user', () => {}, root);
  const cli = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  let saving: NodeJS.Timeout | undefined;
  t.after(async () => {
    clearInterval(saving);
    cli.kill();
    a.dispose(); b.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([a.init(), b.init()]);
  const base = newConversation();
  const write = (id: string, title: string) => writeFile(join(a.dir, id + '.json'), JSON.stringify({ chat: { ...base, id, title } }));
  const shown = (id: string, title: string) => until(() => b.entry(id)?.title === title, id + ' ' + title);
  for (const id of ['one', 'two', 'three', 'four']) await write(id, 'old');
  await b.refresh();
  assert.equal(b.entries().length, 4);
  // The events of those four come late and are collected for 75 ms.
  await new Promise((resolve) => setTimeout(resolve, 200));
  await b.refresh();
  const look = t.mock.method(b as any, 'look');
  const looked = () => [...new Set(look.mock.calls.map((c: any) => c.arguments[0]))].sort();
  await writeFile(join(a.dir, 'collab'), '');
  await Promise.all([write('one', 'new'), write('two', 'new')]);
  await Promise.all([shown('one', 'new'), shown('two', 'new')]);
  assert.deepEqual(looked(), ['one', 'two']);

  // A window that crashes changes no file. Another chat saved all the while must not put the check off.
  await writeFile(join(a.dir, 'three.active'), JSON.stringify([cli.pid]));
  await until(() => b.reason('three') === 'busy', 'in use');
  let n = 0;
  saving = setInterval(() => void write('one', 'save ' + ++n), 200);
  cli.kill();
  await until(() => !b.reason('three'), 'the crash', 4000);
  clearInterval(saving);
  assert.ok(!looked().includes('four'));
  assert.equal(await a.remove('two'), true);
  await until(() => !b.entry('two'), 'the deletion');

  // No events from here on, as when the system drops them.
  (b as any).watcher.close();
  await write('four', 'menu');
  assert.equal(await b.refreshForMenu(), true);
  assert.equal(b.entry('four')?.title, 'menu');
  await write('four', 'nameless event');
  (b as any).touch(null);
  await shown('four', 'nameless event');
  await write('four', 'after a failed scan');
  (b as any).issues.add('scan');
  (b as any).touch('one.json');
  await shown('four', 'after a failed scan');
  await writeFile(join(a.dir, 'three.active'), JSON.stringify([process.pid]));
  await write('four', 'half a minute');
  (b as any).polls = 18;
  (b as any).touch('three.active');
  await shown('four', 'half a minute');
  await rm(join(a.dir, 'three.active'));
  await b.refresh();
  await write('four', 'before the watcher broke');
  (b as any).watcher.emit('error', new Error('gone'));
  assert.equal((b as any).watcher, undefined);
  await (b as any).chain;
  assert.equal(b.entry('four')?.title, 'before the watcher broke');
  await write('four', 'polled');
  await shown('four', 'polled');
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
    ctrl.attach(vscode.fakeView(web) as any);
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
    const dispatch = b.ctrl['dispatch'].bind(b.ctrl);
    const leaked: string[] = [];
    b.ctrl['dispatch'] = async (_session, m) => { leaked.push(m.type); };
    for (const type of ['answerQuestion', 'nativeCommand', 'review', 'rerun', 'retrySave', 'stop', 'retract', 'sendQueued']) {
      await b.web.send({ type, id: chat.id, chat: chat.id, text: 'unsafe' });
    }
    b.ctrl['dispatch'] = dispatch;
    assert.deepEqual(leaked, []);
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
  await a.use(chat, x => { x.work = { name: 'Work name', round: 1 }; return a.save(x, false); });
  assert.deepEqual([a.history().find(row => row.id === id)?.work, a.list()], ['Work name', phone], 'the phone lists chats as before');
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

test('P01S21: search keeps the same hits and targets, ordered by card, reply, steer and conclusion', async () => {
  const { searchConversation } = await import('../core/historySearch');
  const { newConversation } = await import('../core/orchestrator');
  const text = (text: string) => ({ type: 'text', text });
  const card = { id: 'q', status: 'answered', questions: [{ id: '0', prompt: 'tea?', options: [] }] };
  const chat = Object.assign(newConversation(), { name: 'Tea', messages: [
    { id: 'a', role: 'agent', parts: [text('start'), text('final tea'), text('tea twice')], questions: [card],
      questionCuts: [{ at: 1, after: 'a', steers: 0, order: 1, card: 'q' }, { at: 1, after: 'b', steers: 0, order: 3 }],
      splits: [{ at: 1, message: 's' }] },
    { id: 'b', role: 'agent', parts: [text('tea reply')], incoming: [card],
      questionCuts: [{ at: 1, after: 'b', steers: 0, order: 2, card: 'q' }] },
    { id: 's', role: 'user', parts: [text('tea steer')] },
  ] });
  const found = searchConversation(chat, 'tea');
  assert.deepEqual(found.map(h => [h.message, h.part, h.card]), [
    [undefined, undefined, undefined], ['a', undefined, 'q'], ['b', 0, undefined], ['s', 0, undefined], ['a', 1, undefined],
  ]);
  const legacy = structuredClone(chat);
  for (const m of legacy.messages) { delete m.questionCuts; delete m.splits; }
  const original = searchConversation(legacy, 'tea');
  assert.deepEqual(found, [original[0], original[2], original[3], original[4], original[1]]);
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
      { id: 'u', role: 'user', steered: ['claude', 'codex'], parts: [text('已送入，喝完紅茶再喝果汁\n\n`.harness/attachments/privateImage.png`')] },
      { id: 'a', role: 'agent', questions: [card], prompt: 'privateInstruction', suggestion: 'privateNext',
        parts: [text('第一段'), { type: 'tool', detail: 'privateArgs' }, text('GETVALUE() 和 a.b[0] 果汁果汁'), text('末段原文')] },
      { id: 'b', role: 'agent', incoming: [card], parts: [text('aXb0\n<!-- next: privateTrailer -->')] },
      { id: 'p', role: 'agent', kind: 'plan', parts: [text('公開計畫\n```team-plan\nprivatePlan'), text('privateRest')] },
      { id: 'md', role: 'agent', parts: [text('已經**合進** `main` 的 [清單](https://example.org)裡。')] },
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
  const inline = find('合進 MAIN 的')[0];
  assert.deepEqual([inline.before, inline.match, inline.after], ['已經', '合進 main 的', ' 清單裡。']);
  assert.equal(find('main 的 清單裡').length, 1);
  assert.equal(find('**合進** `main`').length, 1);
  assert.equal(find('保留 原碼').length, 0);
  assert.equal(find('保留 **原碼**').length, 1);
  assert.deepEqual(find('第一段GETVALUE'), []);
  assert.deepEqual(find('private'), []);
  for (const q of ['aX', '公開計畫', '飲料', '系統']) assert.doesNotMatch(JSON.stringify(find(q)), /private/);
  card.status = 'sending';
  assert.deepEqual(find('再加一份'), []);
  // The heading counts once, by the name on screen or the first message kept under it (P01S34 D3).
  Object.assign(chat, { work: { name: '點心訂購', round: 1 } });
  assert.deepEqual(['點心訂購', '配方', '原標題'].map(q => find(q).length), [0, 1, 1], 'a name the user replaced is not on screen');
  Object.assign(chat, { name: undefined });
  assert.deepEqual(['點心訂購', '原標題'].map(q => find(q).length), [1, 1]);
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
  const chat = newConversation(), stable = newConversation(), unopened = newConversation();
  chat.name = 'Alpha';
  stable.name = 'Alpha stable';
  unopened.name = 'Alpha unopened';
  // From before there were numbers: only pinned or archived since.
  await a.use(unopened, current => a.save(current, false, 'detached'));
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
  // Another window opens the old chat: the same search shows its number without reading the chat again (P01S34C01).
  const numbered = () => view.posted.flatMap((p: any) => p.rows ?? []).filter((r: any) => r.id === unopened.id).map((r: any) => r.number);
  assert.deepEqual(numbered(), [undefined]);
  await a.opened(unopened);
  await b.refresh();
  await until(() => numbered().length === 2, 'the number');
  assert.equal(numbered()[1], a.numbers!.get(unopened.id));
  assert.ok(numbered()[1] && !reads.includes(unopened.id));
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

numberTest('C02 window leases survive idle, discard a crashed process and tolerate a corrupt file', { timeout: 90_000 }, async t => {
  const { spawn } = await import('node:child_process');
  const { statSync } = await import('node:fs');
  const worker = process.env.HARNESS_WINDOW_WORKER;
  if (worker && process.send) {
    const other = new OpenChats(worker);
    await other.update(['both', 'peer', 'four']);
    process.send('ready');
    await once(process, 'message');
    return;
  }
  const { dir } = numberFixture(t);
  const folder = join(dir, 'collab', 'v1', 'windows');
  const local = new OpenChats(dir);
  await local.update(['both', 'two', 'three']);
  const child = spawn(process.execPath, ['--test-name-pattern=^C02 window leases', __filename], {
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, HARNESS_WINDOW_WORKER: dir },
    windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await exit;
    await local.dispose();
  });
  assert.equal((await Promise.race([once(child, 'message'), exit.then(() => [])]))[0], 'ready');
  const stamp = () => readdirSync(folder).sort().map(f => {
    const s = statSync(join(folder, f), { bigint: true });
    return [f, s.ino, s.mtimeNs];
  });
  const before = stamp();
  assert.equal(before.length, 2);
  assert.deepEqual(await local.read(), new Set(['both', 'peer', 'four', 'two', 'three']));
  await local.update(['three', 'two', 'both', 'both']);
  // Keep routine runs fast. The release check uses a full minute of actual idle time.
  if (process.env.HARNESS_CHECK_IDLE === '1') await new Promise(resolve => setTimeout(resolve, 60_000));
  assert.deepEqual(stamp(), before);
  child.kill();
  await exit;
  assert.deepEqual(await local.read(), new Set(['both', 'two', 'three']));
  assert.equal(stamp().length, 1);
  const broken = new OpenChats(dir);
  try {
    await broken.update(['bad']);
    writeFileSync(join(folder, broken['id'] + '.json'), '{');
    assert.deepEqual(await local.read(), new Set(['both', 'two', 'three']));
  } finally { await broken.dispose(); }
  await local.update([]);
  assert.deepEqual(stamp(), []);
  await local.update(['again']);
  await local.dispose();
  assert.deepEqual(stamp(), []);
});

numberTest('C09 saved record: list and read a first turn or a sole speaker, but never a missing or deleted chat', async t => {
  const { dir } = numberFixture(t);
  const before = { path: vscode.mock.workspaceDir, remote: vscode.env.remoteName };
  vscode.mock.workspaceDir = dir;
  vscode.env.remoteName = undefined;
  const store = new ConversationStore({
    globalStorageUri: vscode.Uri.file(join(dir, 'profile')), storageUri: vscode.Uri.file(join(dir, 'workspace')),
    workspaceState: vscode.memento(),
  } as any, undefined, undefined, join(dir, 'private'));
  t.after(async () => {
    await store.dispose();
    vscode.mock.workspaceDir = before.path;
    vscode.env.remoteName = before.remote;
  });
  await store.ready;
  const shared = store.shared!;
  const chat = newConversation();
  chat.name = 'Notes';
  const data = join(shared.dir, chat.id + '.json');
  const first: ChatMessage = { id: 'first', role: 'agent', agent: 'claude', status: 'done', createdAt: 3, parts: [{ type: 'text', text: 'public reply' }] };
  const other: ChatMessage = { ...first, id: 'other', createdAt: 5, agent: 'codex', status: 'error', parts: [] };
  const save = () => writeFileSync(data, JSON.stringify({ chat }));
  const number = (await store.numbers!.assign(chat.id))!;
  const ask = () => store.readChat('source', number);
  await store.windows!.update([chat.id]);
  const missing = await store.readChat('source', number + 1000);
  assert.deepEqual(missing, { status: 'unreachable' });
  // An open but unsaved page has no record. The first saved request is enough.
  assert.deepEqual(await store.otherChats('source'), []);
  assert.deepEqual(await ask(), missing);
  chat.messages = [{ id: 'start', role: 'user', createdAt: 1, status: 'done', parts: [{ type: 'text', text: 'First request' }] },
    { ...first, status: 'streaming', parts: [{ type: 'text', text: 'unfinished' }] }];
  save();
  await shared.refresh();
  assert.deepEqual(await store.otherChats('source'), [{ number, name: chat.name, speakers: [] }]);
  await shared.use((await shared.load(chat.id))!, async () => {
    const pending = await ask();
    assert.ok(pending.status === 'ok');
    assert.deepEqual(pending.speakers, []);
    assert.deepEqual(pending.busy, ['claude']);
    assert.match(pending.record.text, /First request/);
    assert.doesNotMatch(pending.record.text, /unfinished/);
  });
  chat.messages = [first, other];
  const q = { id: 'q', secret: true, prompt: 'private-question', options: [], multiple: false, allowOther: true };
  for (const questions of [undefined, [{ id: 'card', status: 'answered' as const, questions: [q],
    answers: { q: { options: [], text: 'SECRET_ANSWER' } } }]]) {
    other.questions = questions;
    save();
    await shared.refresh();
    const single = await ask();
    assert.ok(single.status === 'ok' && single.record.text.includes('public reply'));
    const roster = await store.otherChats('source');
    assert.deepEqual(roster, [{ number, name: chat.name, speakers: ['claude'] }]);
    assert.doesNotMatch(JSON.stringify([single, roster]), /SECRET_ANSWER|private-question/);
  }
  q.secret = false;
  q.prompt = 'public';
  save();
  await shared.refresh();
  assert.equal((await ask()).status, 'ok');
  assert.deepEqual(await store.otherChats('source'), [{ number, name: chat.name, speakers: ['claude', 'codex'] }]);
  assert.deepEqual(await store.otherChats(chat.id), []);
  assert.deepEqual(await store.readChat(chat.id, number), { status: 'self' });
  assert.ok(!('speakers' in shared.entries()[0]));
  // Readers must use the speakers in the saved transcript even if the roster has not refreshed yet.
  other.questions = undefined;
  save();
  const changed = await ask();
  assert.ok(changed.status === 'ok');
  assert.deepEqual(changed.speakers, ['claude']);
  other.status = 'done';
  other.parts = [{ type: 'text', text: 'final' }];
  save();
  const original = readFileSync(data);
  const use = t.mock.method(shared, 'use');
  const open = await ask();
  assert.ok(open.status === 'ok' && open.record.text.includes('final') && !open.state);
  assert.equal(use.mock.callCount(), 0);
  assert.deepEqual(readFileSync(data), original);
  assert.equal(existsSync(join(shared.dir, chat.id + '.active')), false);
  assert.deepEqual(store.list(), []);
  other.parts[0] = { type: 'text', text: 'not saved' };
  assert.deepEqual(await ask(), open);
  await store.windows!.update([]);
  const closed = await ask();
  assert.ok(closed.status === 'ok' && closed.state === 'closed');
  await shared.use((await shared.load(chat.id))!, async current => {
    current.messages.push({ ...first, id: 'pending', status: 'streaming', parts: [{ type: 'text', text: 'not finished' }] });
    await shared.prepare(current)!();
    const old = await ask();
    assert.ok(old.status === 'ok' && old.state === 'old');
    await store.windows!.update([chat.id]);
    const busy = await ask();
    assert.ok(busy.status === 'ok' && busy.state === undefined && busy.busy[0] === 'claude');
    assert.doesNotMatch(busy.record.text, /not finished/);
  });
  await shared.remove(chat.id);
  assert.deepEqual(await ask(), missing);
  const broken = (await store.numbers!.assign('broken'))!;
  writeFileSync(join(shared.dir, 'broken.json'), '{');
  assert.deepEqual(await store.readChat('source', broken), { status: 'unreadable' });
});

async function desktopFixture(t: import('node:test').TestContext) {
  const { Controller } = await import('../host/controller');
  const { dir } = numberFixture(t);
  const before = { path: vscode.mock.workspaceDir, remote: vscode.env.remoteName, settings: vscode.mock.settings };
  vscode.mock.workspaceDir = dir;
  vscode.env.remoteName = undefined;
  vscode.mock.settings = {
    'harness.agents.claude.path': fakeCli('claude-stream.jsonl'), 'harness.agents.codex.path': fakeCli('codex-stream.jsonl'),
    'harness.agents.gemini.path': fakeCli('gemini-stream.jsonl'), 'harness.language': 'en',
  };
  const ctrl = new Controller({
    subscriptions: [], extensionUri: vscode.Uri.file(resolve(__dirname, '..')),
    globalStorageUri: vscode.Uri.file(join(dir, 'profile')), storageUri: vscode.Uri.file(join(dir, 'workspace')),
    globalState: vscode.memento(), workspaceState: vscode.memento(), secrets: vscode.secretStorage(),
  } as any, vscode.window.createOutputChannel() as any, join(dir, 'private'));
  const store = ctrl['store'];
  const shared = store.shared!;
  const remote = new OpenChats(shared.dir, 'untitled:7');
  t.after(async () => {
    await remote.dispose();
    await ctrl.shutdown();
    ctrl.dispose();
    vscode.mock.workspaceDir = before.path;
    vscode.mock.settings = before.settings;
    vscode.env.remoteName = before.remote;
  });
  await store.ready;
  return { ctrl, store, shared, remote };
}

numberTest('S36 chat menu: recover after history initialization failed without reopening the window', async t => {
  const { SharedHistory } = await import('../host/sharedHistory');
  const history = new SharedHistory('project', 'profile', () => {}, numberFixture(t).dir);
  t.after(() => history.dispose());
  mkdirSync(history.dir, { recursive: true });
  const identity = join(history.dir, 'project');
  writeFileSync(identity, 'different-project');
  await history.init();
  assert.equal(await history.refreshForMenu(), false);
  writeFileSync(identity, history.cwd);
  assert.deepEqual(await Promise.all([history.refreshForMenu(), history.refreshForMenu()]), [true, true]);
  assert.equal(history.problem, false);
});

numberTest('S36 chat menu: distinguish an empty project, partial history, stale rows and read errors', async t => {
  const { ctrl, store, shared } = await desktopFixture(t);
  const view = vscode.fakeView();
  ctrl.attach(view as any);
  const web = view.webview;
  const chat = ctrl['sidebar'].orch.conversation.id;
  const check = async (rows: unknown[], unreadable = false, project: string = store.project) => {
    const start = web.posted.length;
    const req = { project, chat, request: String(start) };
    await web.send({ type: 'listChats', ...req });
    assert.deepEqual(web.posted.slice(start).filter(m => m.type === 'chatMenu'), [
      { type: 'chatMenu', ...req, rows, ...(unreadable && { unreadable: true }) },
    ]);
  };
  await check([]);
  await check([], true, 'wrong-project');
  const marker = join(shared.dir, 'blocked.active');
  mkdirSync(marker);
  await check([], true);
  rmSync(marker, { recursive: true });
  await check([]);
  const peer = newConversation();
  peer.name = 'database';
  peer.messages = ['claude', 'codex'].map((agent, i) => ({
    id: agent, agent, role: 'agent', status: 'done', parts: [{ type: 'text', text: 'saved' }], createdAt: i,
  }));
  const savePeer = () => writeFileSync(join(shared.dir, peer.id + '.json'), JSON.stringify({ chat: peer }));
  const number = await store.numbers!.assign(peer.id);
  const rows = [{ number, name: peer.name, state: 'closed' }];
  // Check the actual webview reply, including the absence of a disabled reason.
  const second = peer.messages.pop()!;
  peer.messages[0].status = 'streaming';
  savePeer();
  await shared.use((await shared.load(peer.id))!, async () => {
    await check([{ ...rows[0], state: 'running' }]);
  });
  peer.messages[0].status = 'done';
  savePeer();
  await check(rows);
  peer.messages.push(second);
  savePeer();
  writeFileSync(join(shared.dir, 'broken.json'), '{');
  await check(rows);
  assert.ok(shared.problem);
  await check([], true, 'wrong-project');

  // An unreadable writer marker aborts the scan, unlike a single broken transcript.
  mkdirSync(marker);
  await check(rows, true);
  rmSync(marker, { recursive: true });
  await check(rows);

  const dir = join(shared.dir, 'collab', 'v1');
  const primary = join(dir, 'numbers.json'), backup = join(dir, 'numbers.bak.json');
  const good = readFileSync(primary);
  writeFileSync(primary, '{');
  await check(rows);
  writeFileSync(backup, '{');
  await check(rows, true);
  writeFileSync(primary, good);
  writeFileSync(backup, good);
  await check(rows);
  rmSync(primary);
  mkdirSync(primary);
  await check(rows, true);
  assert.equal(store.numbers!.broken, false);
  rmSync(primary, { recursive: true });
  writeFileSync(primary, good);
  await check(rows);

  const fail = t.mock.method(store, 'chatMenu', async () => { throw new Error('read failed'); });
  await check([], true);
  fail.mock.restore();
  await check(rows);
});

numberTest('C02 desktop: hidden tabs register, keep their marks and resolve links beyond the first page', async t => {
  const { ctrl, store, shared, remote } = await desktopFixture(t);
  const a = newConversation(), b = newConversation();
  a.name = 'sidebar';
  b.name = 'database';
  b.title = 'first';
  b.updatedAt = 1;
  b.messages = ['claude', 'codex'].map((agent, i) => ({
    id: agent, agent, role: 'agent', status: 'done', parts: [{ type: 'text', text: 'saved' }], createdAt: i,
  }));
  for (const chat of [a, b, ...Array.from({ length: 101 }, () => newConversation())]) {
    writeFileSync(join(shared.dir, chat.id + '.json'), JSON.stringify({ chat }));
  }
  await store.refresh();
  await store.numbers!.assign(a.id);
  const number = (await store.numbers!.assign(b.id))!;
  await store.setLast(a.id);
  await ctrl['loadLast']();
  await settled();
  assert.deepEqual(await store.windows!.read(), new Set(), 'a background load is not an open sidebar');
  const view = vscode.fakeView();
  ctrl.attach(view as any);
  const panel = vscode.fakePanel();
  panel.setVisible(false);
  await ctrl.restorePanel(panel as any, { conversationId: b.id });
  await settled();
  assert.deepEqual(await store.windows!.read(), new Set([a.id, b.id]));
  const local = ctrl['owner'](b.id)!;
  const watch = watched(panel.webview);
  const pending = (n: number, order: number): ChatMessage => ({
    id: 'work' + n, role: 'agent', agent: 'claude', parts: [], createdAt: 3, status: 'streaming',
    questions: [{ id: 'ask' + n, questions: [], member: { target: 'codex', chat: { number: n } }, status: 'waiting' }],
    questionCuts: [{ at: 0, card: 'ask' + n, order, after: 'codex', steers: 0 }],
  });
  const late = pending(5, 2), early = pending(4, 1);
  const conversation = local.orch.conversation;
  conversation.messages.push(late, early);
  let running = true;
  Object.defineProperty(local.orch, 'running', { configurable: true, get: () => running });
  const check = async (suffix: string) => {
    ctrl['scheduleEmit'](local);
    await until(() => panel.title === '#' + number + ' database' + suffix, 'hidden tab ' + suffix);
  };
  await check(' ⇄ #4');
  early.questions!.push({ id: 'user', questions: [], status: 'waiting' });
  await check(' · ' + i18n().host.tabStatus.waiting);
  early.questions!.pop();
  await check(' ⇄ #4');
  early.questions![0].status = 'answered';
  await check(' ⇄ #5');
  running = false;
  late.status = early.status = 'stopped';
  await check(' · ' + i18n().host.tabStatus.stopped);
  assert.equal(watch.frames.length, 0);
  assert.ok(!store.page({ recent: 1, pinned: 1, archived: 1 }).history.some(e => e.id === b.id));
  const req = { project: store.project, chat: a.id, request: 'r1' };
  const web = view.webview;
  await web.send({ ...req, type: 'lookupChats', numbers: [number, 1] });
  assert.deepEqual(web.posted.find(m => m.type === 'chatNames')?.names, { [number]: ['database', 'first'] });
  await web.send({ ...req, type: 'listChats' });
  assert.deepEqual(web.posted.find(m => m.type === 'chatMenu')?.rows, [{ number, name: 'database', state: 'open' }]);
  const click = () => web.send({ ...req, type: 'revealChat', number });
  await click();
  assert.equal(panel.reveals, 1);
  panel.dispose();
  await settled();
  assert.deepEqual(await store.windows!.read(), new Set([a.id]));
  // P01S34C04: a window that doesn't listen, one VS Code can't go to, then one it can.
  const said = vscode.mock.infos;
  await remote.update([b.id]);
  await click();
  assert.equal(said.at(-1), i18n().host.chats.silent(number));
  const asked: string[] = [], opened: any[] = [];
  await remote.listen(async id => { asked.push(id); return true; });
  const open = (fn: (...a: any[]) => void) => vscode.mock.commands.set('vscode.openFolder', fn);
  t.after(() => vscode.mock.commands.delete('vscode.openFolder'));
  open(() => { throw new Error('gone'); });
  await click();
  assert.equal(said.at(-1), i18n().host.chats.ready(number));
  const count = said.length;
  open((uri, options) => {
    opened.push([uri.toString(), options]);
    for (const fn of vscode.mock.onWindowState) fn({ focused: false });
  });
  await click();
  assert.deepEqual([asked, said.length], [[b.id, b.id], count]);
  assert.deepEqual(opened, [[vscode.Uri.parse('untitled:7').toString(), { forceNewWindow: true, noRecentEntry: true }]]);
  assert.equal(ctrl['sidebar'].orch.conversation.id, a.id, 'nothing opens here while another window has it');
  assert.deepEqual(readdirSync(join(store.shared!.dir, 'collab', 'v1', 'show')), []);

  // The other way round: this window is asked for a tab VS Code hasn't loaded since a restart, then for one it lacks.
  const groups = vscode.window.tabGroups as any;
  groups.all = [{ viewColumn: 2, tabs: [{ label: 'notes.md' }, { label: '#' + number + ' database', input: { viewType: 'mainThreadWebview-harness.panel' } }] }];
  t.after(() => { delete groups.all; vscode.mock.commands.delete('workbench.action.openEditorAtIndex'); });
  const shown: unknown[] = [];
  vscode.mock.commands.set('workbench.action.openEditorAtIndex', at => shown.push(at));
  assert.equal(await remote.show(store.windows!.id, b.id), true);
  assert.deepEqual([vscode.mock.executed.at(-2), shown], ['workbench.action.focusSecondEditorGroup', [1]]);
  // At work in the background, it still has that tab: no second one.
  running = true;
  assert.ok(ctrl['owner'](b.id) === local && !local.panel);
  const panels = vscode.mock.panels.length;
  assert.equal(await remote.show(store.windows!.id, b.id), true);
  assert.deepEqual([shown, vscode.mock.panels.length], [[1, 1], panels]);
  running = false;
  delete groups.all;
  assert.equal(await remote.show(store.windows!.id, b.id, 300), false);

  // Open nowhere: it opens here.
  await remote.update([]);
  await click();
  assert.ok(ctrl['owner'](b.id)?.panel);
  assert.deepEqual([vscode.mock.panels.length, said.length], [panels + 1, count]);
});

numberTest('C09 host: single speaker vs missing, phone vs desktop and bytes reaching a separate reader', async t => {
  const { Controller } = await import('../host/controller');
  const { dir } = numberFixture(t);
  const before = { path: vscode.mock.workspaceDir, remote: vscode.env.remoteName, settings: vscode.mock.settings };
  vscode.mock.workspaceDir = dir;
  vscode.env.remoteName = undefined;
  vscode.mock.settings = { 'harness.routing.classifier': 'heuristic', 'harness.language': 'en' };
  const logs: string[] = [];
  const ctrl = new Controller({
    subscriptions: [], extensionUri: vscode.Uri.file(resolve(__dirname, '..')),
    globalStorageUri: vscode.Uri.file(join(dir, 'profile')), storageUri: vscode.Uri.file(join(dir, 'workspace')),
    globalState: vscode.memento(), workspaceState: vscode.memento(), secrets: vscode.secretStorage(),
  } as any, { ...vscode.window.createOutputChannel(), info: (s: string) => logs.push(s), error: (s: string) => logs.push(s) } as any,
  join(dir, 'private'));
  t.after(async () => {
    await ctrl.shutdown();
    ctrl.dispose();
    vscode.mock.workspaceDir = before.path;
    vscode.mock.settings = before.settings;
    vscode.env.remoteName = before.remote;
  });
  const store = ctrl['store'], sidebar = ctrl['sidebar'];
  await store.ready;
  const root = store.shared!.dir;
  const source = sidebar.orch.conversation;
  const target = newConversation();
  target.name = 'SOLO_TITLE';
  const file = join(root, target.id + '.json');
  const first: ChatMessage = { id: 'A', role: 'agent', agent: 'claude', createdAt: 10, status: 'done',
    parts: [{ type: 'text', text: 'SOLO_TOKEN' }],
    questions: [{ id: 'secret', status: 'answered',
      questions: [{ id: 'key', prompt: 'HIDDEN_Q', secret: true, options: [], multiple: false, allowOther: true }],
      answers: { key: { options: [], text: 'HIDDEN_A' } } }] };
  target.messages = [first];
  const save = async () => {
    writeFileSync(file, JSON.stringify({ chat: target }));
    await store.refresh();
  };
  await save();
  await store.numbers!.assign(source.id);
  const number = (await store.numbers!.assign(target.id))!;
  const read = t.mock.method(store, 'readChat');
  const list = t.mock.method(store, 'otherChats');
  const prompts: import('../core/types').RunRequest[] = [];
  const results: any[] = [];
  let readers = 0;
  let requested = number;
  for (const id of ['claude', 'codex']) {
    ctrl['statuses'][id] = { id, installed: true, version: '3.0.0' };
    const adapter = ctrl['adapters'][id];
    adapter.readLimits = async () => undefined;
    adapter.run = async req => {
      prompts.push(req);
      if (req.record) {
        readers++;
        return { ok: true, text: 'verified' };
      }
      if (req.memberTool) {
        let receipt!: (ok: boolean) => void;
        results.push(await new Promise(resolve => {
          receipt = req.memberTool!('ask_member', { chat: requested, question: 'What changed?' }, v => { resolve(v); return true; });
        }));
        receipt(true);
      }
      return { ok: true, text: 'done', sessionId: id };
    };
  }
  const send = async (agent: string, phone = false, autonomy: 'readonly' | 'auto' | 'full' = 'full') => {
    const m = { type: 'send' as const, text: '@' + agent + ' 問 #2', phone, prefs: { ...sidebar.prefs, autonomy } };
    if (phone) {
      const before = prompts.length;
      await ctrl['telegram']['host'].post(m);
      await until(() => prompts.length > before && !sidebar.orch.running && !store.shared!.holds(source), 'phone finished');
    } else {
      await store.use(source, async () => { await sidebar.run(m); await sidebar.flush(); await store.drain(); });
    }
  };
  for (const mode of ['readonly', 'auto', 'full'] as const) await send('claude', true, mode);
  assert.deepEqual(prompts.map(p => p.autonomy), ['readonly', 'auto', 'full']);
  for (const p of prompts) {
    assert.ok(p.fromPhone && !p.memberTool && !p.turn?.chats);
    assert.doesNotMatch(JSON.stringify(p), /open chats|across chats|SOLO_|HIDDEN_/);
  }
  assert.deepEqual([list.mock.callCount(), read.mock.callCount(), readers], [0, 0, 0]);
  for (const id of ['claude', 'codex']) {
    requested = number;
    await send(id);
    requested = number + 999;
    await send(id);
    assert.equal(results.at(-2).status, 'answered');
    assert.equal(results.at(-2).source.by, 'claude');
    assert.deepEqual(results.at(-2).answer, ['verified']);
    assert.equal(results.at(-1).reason, 'unreachable');
  }
  assert.equal(readers, 2);
  assert.ok(prompts.filter(p => p.record).every(p => p.prompt.includes('SOLO_TOKEN')));
  readers = 0;
  const saved = () => readFileSync(join(root, source.id + '.json'), 'utf8');
  assert.doesNotMatch(JSON.stringify([saved(), logs, prompts, results]), new RegExp('HIDDEN_|' + target.id));
  const q = { id: 'a', prompt: 'public question', options: [], multiple: false, allowOther: true };
  target.messages.push(
    { ...first, id: 'b', createdAt: 11, agent: 'codex', endedAt: 12,
      parts: [{ type: 'text', text: 'FINAL_TOKEN\n```team-plan\nHIDDEN_PLAN\n```' }], kind: 'plan',
      questions: [{ id: 'card', questions: [q, { ...q, id: 'b', secret: true, prompt: 'HIDDEN_Q' }], status: 'answered',
        answers: { a: { options: [], text: 'public answer' }, b: { options: [], text: 'HIDDEN_A' } } },
        { id: 'cross', status: 'answered', questions: [{ ...q, prompt: 'HIDDEN_CROSS' }], member: { target: 'claude', chat: { number: 7 } } }] },
    ...(['streaming', 'stopped'] as const).map(status => ({ ...first, id: status, status, parts: [{ type: 'text' as const, text: 'HIDDEN_' + status }] })));
  await save();
  const snapshot = readFileSync(file);
  requested = number;
  read.mock.resetCalls();
  const viewer = ctrl['createSession']('panel');
  ctrl['focused'](viewer);
  const phoneChat = () => ctrl['telegram']['host'].state().conversation.id;
  const viewing = phoneChat();
  assert.notEqual(viewing, source.id);
  await send('claude');
  assert.deepEqual([read.mock.callCount(), readers], [1, 1]);
  assert.equal(results.at(-1).source.by, 'codex');
  assert.equal(results.at(-1).source.until, 12);
  assert.match(prompts.at(-1)!.prompt, /SOLO_TOKEN.*FINAL_TOKEN.*public answer/s);
  assert.doesNotMatch(prompts.at(-1)!.prompt, /HIDDEN_/);
  assert.doesNotMatch(saved() + logs.join(''), /SOLO_TOKEN|FINAL_TOKEN|HIDDEN_/);
  assert.deepEqual(readFileSync(file), snapshot);
  assert.equal(ctrl['target'], viewer);
  assert.equal(phoneChat(), viewing);
  assert.equal(sidebar.orch.conversation.id, source.id);
  target.messages.push({ id: 'long', role: 'user', createdAt: 30, status: 'done',
    parts: [{ type: 'text', text: 'HEAD' + 'x'.repeat(26_000) + 'TAIL' }] });
  await save();
  await send('claude');
  const body = prompts.at(-1)!.prompt.split('--- BEGIN RECORD ---\n')[1].split('\n--- END RECORD ---')[0];
  assert.equal(body.length, 24_000);
  assert.match(body, /HEAD.*中間已略去.*TAIL$/);
  assert.equal(results.at(-1).source.until, 30);
  const card = source.messages.at(-1)!.questions!.at(-1)!.member!.chat!;
  assert.deepEqual([card.from, card.until], [30, 30]);
});

test('hand-over host: racing manual work and a queued retry admit exactly one writer twenty times', async t => {
  const { JobFiles, jobId } = await import('../host/jobFiles');
  const { step } = await import('../core/jobs');
  const { dir } = numberFixture(t);
  const a = new JobFiles(dir, () => {}, assert.fail);
  const b = new JobFiles(dir, () => {}, assert.fail);
  t.after(() => { a.dispose(); b.dispose(); });
  for (let i = 0; i < 20; i++) {
    const id = jobId('a', String(i), 'b');
    await a.create({ id, v: 1, rev: 1, at: 1, since: 1, kind: 'work', quote: 'go', task: 'work',
      from: { chat: 'a', number: 1, name: 'a', member: 'claude', message: String(i), reply: 'r', window: 'a' },
      to: { chat: 'b', number: 2, name: 'b' }, turns: {}, fails: [], wake: 'go', state: 'sent',
      count: { runs: 1, proposals: 0, replies: 0, questions: 0, judges: 0, probes: 0, nudges: 0 } });
    const q = await b.change(id, j => step(j, { type: 'receive', host: 'b' }));
    const turn = { who: 'codex', window: 'b', at: 2 };
    const auto = () => a.begin(id, { ...turn, role: 'do', message: 'retry' }, false, q!.rev);
    const direct = () => b.begin(id, { ...turn, role: 'his', message: 'user' });
    const winners = await Promise.all(i % 2 ? [auto(), direct()] : [direct(), auto()]);
    assert.equal(winners.filter(Boolean).length, 1);
    const winner = (await a.read(id))!;
    assert.equal(winner.count.runs, winner.turns.to?.role === 'his' ? 1 : 2);
    await b.change(id, j => step(j, { type: 'stop', by: 'there' }));
    await a.change(id, j => step(j, { type: 'exit', side: 'to' }));
    assert.ok(!await auto() && !await direct());
  }
});

numberTest('stop across: only the writer claims once and a withdrawn request cannot stop a late reader', async t => {
  const { dir } = numberFixture(t);
  const sender = new OpenChats(dir), receiver = new OpenChats(dir);
  t.after(async () => { await Promise.all([sender.dispose(), receiver.dispose()]); });
  let claims = 0, shows = 0, watching = false;
  const show = async () => { shows++; return true; };
  const take = (chat: string) => !watching || chat !== 'b' ? undefined : async (at: number) => {
    assert.equal(at, 123);
    claims++;
    return 'stopped' as const;
  };
  await sender.listen(show);
  await receiver.listen(show, take);
  const path = join(dir, 'collab', 'v1', 'show');
  const ignored = sender.stop('b', 123, 200);
  const file = await until(() => readdirSync(path).find(n => /^stop\..+\.json$/.test(n)), 'stop request');
  assert.equal(await ignored, 'unresponsive');
  watching = true;
  await receiver['take'](file, show, take);
  assert.equal(claims, 0);
  assert.equal(await sender.stop('b', 123), 'stopped');
  assert.equal(claims, 1);
  assert.equal(shows, 0);
  assert.deepEqual(readdirSync(path), []);
});

// Exercise the disk protocol with real sessions. Gate the mock adapter at observable
// boundaries so a second send, an early wake or an edit under the wrong policy is visible.
for (const check of ['history', 'orphan', 'stop', 'retry queued', 'save', 'draft', 'permissions', 'route', 'original', 'original failed',
  'spoken stop', 'spoken number', 'spoken absent', 'spoken relay', 'spoken ahead', 'spoken suggestion',
  'spoken bare', 'spoken suffix', 'spoken card', 'spoken card relay', 'spoken card newer', 'spoken card other', 'spoken card text',
  'stop late', 'stop take', 'stop tab', 'stop across', 'across queue', 'across newer', 'across relay', 'across save', 'across future',
  'private to tool', 'private to tool restored', 'private to silent', 'private to error', 'private to silent restored', 'private to error restored',
  'private from tool', 'private from tool restored', 'private from silent', 'private from error', 'private from silent restored', 'private from error restored',
  'go', 'tell', 'unwatch', 'go failed', 'tell failed', 'unwatch failed'] as const) {
  numberTest('hand-over boundaries: ' + check, async t => {
    const { ChatSession } = await import('../host/session');
    const { JobDesk } = await import('../host/jobDesk');
    const { Router } = await import('../core/router');
    const { prompts } = await import('../core/prompts');
    const { agentName } = await import('../core/appearance');
    const { dir } = numberFixture(t);
    const cwd = join(dir, 'repo');
    mkdirSync(cwd);
    const old = { path: vscode.mock.workspaceDir, remote: vscode.env.remoteName };
    vscode.mock.workspaceDir = cwd;
    vscode.env.remoteName = undefined;
    const context = { storageUri: vscode.Uri.file(join(dir, 'local')), globalStorageUri: vscode.Uri.file(join(dir, 'profile')),
      workspaceState: vscode.memento() } as any;
    const open = () => new ConversationStore(context, undefined, undefined, join(dir, 'shared'));
    const no = () => {};
    const prefs: import('../core/types').Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'full', autopilot: false };
    const adapters: Record<string, import('../core/types').AgentAdapter> = {};
    const available = () => ['claude', 'codex'];
    let store = open();
    const sessions: InstanceType<typeof ChatSession>[] = [];
    const logs: string[] = [];
    const record = (entry: string) => { logs.push(entry); };
    const makeDesk = () => new JobDesk(store, () => sessions, no, record, () => true);
    let desk = makeDesk();
    const create = () => new ChatSession('panel', { ...prefs }, {
      adapters, router: new Router(() => ({ classifier: 'heuristic', affinity: {}, models: {}, strengths: {} }), adapters, () => cwd),
      desk, log: { info: record, error: record }, cwd: () => cwd, available, limits: () => ({}),
      onLimits: no, onRunEnd: no, onExhausted: no, maxHandoffs: () => check.startsWith('across') || check.startsWith('spoken') ? 3 : 0, maxIterations: () => 1,
    }, store, no, no, no);
    const calls: { role: string; text: string; agent: string; access: string }[] = [];
    const results: any[] = [];
    const count = (role: string) => calls.filter(c => c.role === role).length;
    const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const shutdown = async () => {
      desk.dispose();
      for (const s of sessions.splice(0)) s.orch.stop();
      await store.dispose();
    };
    t.after(async () => {
      release();
      await shutdown();
      vscode.mock.workspaceDir = old.path;
      vscode.env.remoteName = old.remote;
    });
    await store.ready;
    const a = create(), b = create();
    sessions.push(a, b);
    const src = a.orch.conversation, dst = b.orch.conversation;
    const privateSide = check.startsWith('private from') ? a : check.startsWith('private to') ? b : undefined;
    const hidden = ['Q7', 'NEVER_SEND_ANSWER'];
    const attempts: any[] = [];
    let tryTake = false;
    for (const c of [src, dst]) {
      c.name = c === src ? 'Source' : 'Target';
      c.messages.push({ id: 'u', role: 'user', createdAt: 1, status: 'done', parts: [{ type: 'text', text: 'Original' }] });
      for (const agent of check === 'spoken stop' ? ['claude'] : available()) c.messages.push({ id: agent, agent, role: 'agent', replyTo: 'u',
        status: 'done', createdAt: c.messages.length + 1, parts: [{ type: 'text', text: 'previous' }] });
      if (c === privateSide?.orch.conversation && check.endsWith('restored'))
        c.messages.at(-1)!.questions = [{ id: 'form', status: 'answered', questions: [
          { id: 'field', prompt: 'Private', options: [], allowOther: true, secret: true, multiple: false },
        ] }];
      await store.use(c, () => store.save(c, false));
      await store.numbers!.assign(c.id);
    }
    await store.windows!.update([src.id, dst.id]);
    const destination = store.numbers!.get(dst.id)!;
    assert.equal(destination, 2);
    const cards = () => a.orch.conversation.messages.flatMap(m => m.jobs ?? []);
    const send = async (s = a, text = 'Send #2', who = 'claude') => {
      assert.ok(await store.use(s.orch.conversation, async latest => {
        if (latest !== s.orch.conversation) s.orch.load(latest);
        await s.run({ type: 'send', text, to: [who], prefs: s.prefs });
        await s.flush();
      }));
    };
    const archived = (id: string) => until(() => !a.job && !b.job &&
      existsSync(join(desk.files['closed'], id + '.json')), 'archived ' + check);
    const reopen = async (ids: string[], draft = false) => {
      const before = calls.slice();
      await shutdown();
      store = open();
      await store.ready;
      desk = makeDesk();
      for (const c of [src, dst]) {
        const s = create();
        s.orch.load((await store.readSaved(c.id))!);
        sessions.push(s);
      }
      await store.windows!.update([src.id, dst.id]);
      await desk['scan']();
      await delay(150);
      await desk['scan']();
      for (const id of ids) assert.equal((await desk.files.read(id))?.state, draft ? 'draft' : 'closed');
      assert.deepEqual(calls, before);
    };
    let aborted = 0, ended = 0, sent = false;
    const originalFails = check === 'original failed';
    const askForChat = check.startsWith('spoken card');
    const failed = !originalFails && check.endsWith(' failed') || check === 'retry queued';
    const after = check.startsWith('tell') ? 'tell' : 'go';
    const task = 'X'.repeat(check === 'route' ? 4000 : 1);
    const files = [join(cwd, 'here'), join(cwd, 'there')];
    const hold = () => b.queue.push({ type: 'send', at: Date.now(), id: 'ahead', text: 'AHEAD', prefs });
    let named = false;
    const outcomes = new Map<string, string>();
    for (const agent of available()) adapters[agent] = {
      id: agent, memberQuestions: true, standing: {}, detect: async () => ({ id: agent, installed: true }),
      userQuestions: () => askForChat ? 'interactive' : undefined,
      async run(req, _emit, signal) {
        const text = req.turn!.task;
        const role = req.once ? sessions.flatMap(s => s.orch.conversation.messages)
          .find(m => m.status === 'streaming' && m.agent === agent && m.jobRun)?.jobRun?.role ?? 'unknown' :
          text.includes('Send') ? 'send' : 'local';
        calls.push({ role, text, agent, access: req.autonomy });
        const tool = (name: 'hand_over' | 'report_back', args: object) => new Promise<any>(resolve => {
          req.memberTool!(name, args, value => { resolve(value); return true; });
        });
        if (check.startsWith('spoken')) {
          if (text.includes('TARGET_WAIT')) {
            await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }));
            aborted++;
            return { ok: false, text: '', stopped: true };
          }
          if (text.includes('SENDER_WAIT')) {
            await gate;
            return { ok: true, text: 'done' };
          }
          if (agent === 'claude' && askForChat && text.includes('Stop next door')) {
            // Exercise the live form. Option IDs are intentionally unrelated to chat numbers.
            const finish = req.askUser!([{ id: 'chat', prompt: 'Which chat?', multiple: false, allowOther: true,
              options: [{ id: 'a', label: '#2 Target' }, { id: 'b', label: '#12 Other' }] }], () => true);
            const q = a.orch.conversation.messages.at(-1)!.questions!.at(-1)!;
            const choice = check === 'spoken card text' ? { options: [], text: '2' } :
              { options: [check === 'spoken card other' ? 'b' : 'a'] };
            a.orch.questions.answer(q.id, { answers: { chat: choice } });
            finish(true);
            assert.equal(q.status, 'answered');
          }
          if (agent === 'claude' && (check === 'spoken relay' || check === 'spoken card relay' || check === 'spoken suggestion'))
            return { ok: true, text: '@codex please stop #2' };
          // A second member or reordered arguments must see the same receipt.
          results.push(await tool('hand_over', { mode: 'stop', chat: 2 }));
          if (check === 'spoken stop') results.push(await tool('hand_over', { chat: 2, mode: 'stop' }));
          if (check === 'spoken absent') results.push(await tool('hand_over', { chat: 99, mode: 'stop' }));
          return { ok: true, text: 'checked' };
        }
        if (check.startsWith('across') && role === 'local') {
          if (text.includes('RELAY') && agent === 'claude') {
            await gate;
            return { ok: true, text: '@codex check this' };
          }
          if (text.includes('NEW')) {
            if (check === 'across newer') await new Promise<void>(done =>
              signal.addEventListener('abort', () => { aborted++; done(); }, { once: true }));
            else await gate;
            return { ok: true, text: 'new done' };
          }
          await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }));
          aborted++;
          await delay(60);
          ended++;
          return { ok: false, stopped: true, text: '' };
        }
        if (privateSide) {
          if (privateSide === a && role === 'do') {
            await tool('report_back', { status: 'question', text: 'Please clarify.' });
            return { ok: true, text: 'waiting' };
          }
          if (role === 'on') {
            await tool('report_back', { status: 'done', text: 'OK' });
            return { ok: true, text: 'OK' };
          }
          if (privateSide === a ? role === 'answer' : role === 'do' || role === 'nudge') {
            if (check.includes('tool')) {
              const status = privateSide === a ? 'answer' : 'done';
              if (!check.endsWith('restored')) for (const value of hidden) attempts.push(await tool('report_back', { status, text: value }));
              await tool('report_back', { status, text: 'ONLY_PUBLIC' });
              return { ok: true, text: hidden.join(' ') };
            }
            const value = hidden.join(' ');
            return check.includes('error') ? { ok: false, error: value, text: '' } : { ok: true, text: value };
          }
        }
        if (check === 'permissions' && req.autonomy !== 'readonly') writeFileSync(files[role === 'do' || role === 'local' ? 1 : 0], text);
        if (role === 'send') {
          const only = check === 'permissions' && /Send #(1|20)$/.exec(text);
          if (only) {
            results.push(await tool('hand_over', { chat: Number(only[1]), task }));
            return { ok: true, text: 'ok' };
          }
          if (check === 'route') results.push(await tool('hand_over', { chat: destination, task: task + 'x' }));
          if (check === 'permissions' && !text.endsWith('Send #2')) results.push(await tool('hand_over', {}));
          results.push(await tool('hand_over', { chat: destination, after, task: check.startsWith('original') ? undefined : task, why: 'Target', member: named ? 'claude' : undefined,
            mode: check.startsWith('original') ? 'result' : check === 'draft' ? 'draft' : 'do' }));
        } else if ((role === 'do' && !tryTake || role === 'take') && check.startsWith('stop')) {
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
          aborted = performance.now();
          await delay(check === 'stop late' ? 5000 : 35);
          ended++;
          return { ok: false, stopped: true, text: '' };
        } else if (role === 'do') {
          if (tryTake) {
            if (check === 'stop take') attempts.push(await tool('hand_over', { mode: 'stop', chat: 1 }));
            return { ok: false, text: '', error: 'test failure' };
          }
          if (check.startsWith('unwatch')) await gate;
          if (failed) return { ok: false, text: '', error: 'FAILED' };
          if (check.startsWith('original')) {
            const outcome = outcomes.get(text.includes('FIRST_GOAL') ? 'FIRST_GOAL' : 'SECOND_GOAL')!;
            await tool('report_back', { status: outcome === 'FIRST_ERROR' ? 'blocked' : 'done', text: outcome });
          } else {
            results.push(await tool('report_back', { status: 'done', text: 'DELIVERY' }));
            sent = true;
            if (check === 'save') await gate;
          }
        } else if (role === 'judge' && tryTake) {
          if (check === 'stop take') attempts.push(await tool('hand_over', { mode: 'stop', chat: 2 }));
          attempts.push(await tool('hand_over', { take: true }));
        } else if (role === 'judge' && check === 'retry queued') {
          hold();
          results.push(await tool('hand_over', { task: 'RETRY' }));
        } else if (role === 'local' && text.includes('FIRST_GOAL')) {
          await gate;
          outcomes.set('FIRST_GOAL', originalFails ? 'FIRST_ERROR' : 'FIRST_OK');
          if (originalFails) return { ok: false, text: '', error: 'FIRST_ERROR' };
          return { ok: true, text: 'FIRST_OK' };
        }
        if (text.includes('SECOND_GOAL')) outcomes.set('SECOND_GOAL', 'SECOND_OK');
        return { ok: true, text: text.includes('SECOND_GOAL') ? 'SECOND_OK' : 'ok' };
      },
    };

    const latest = () => cards().at(-1)!.id;
    if (privateSide) {
      if (check.endsWith('restored')) {
        privateSide.orch.load((await store.readSaved(privateSide.orch.conversation.id))!);
        assert.equal(privateSide.orch.questions.secrets.size, 0);
        assert.ok(privateSide.orch.conversation.messages.some(m => m.questions?.[0].questions[0].secret));
      } else for (const value of hidden) privateSide.orch.questions.secrets.add(value);
      await send();
      await archived(latest());
      const from = privateSide === a;
      const other = (from ? b : a).orch.conversation;
      const receipts = calls.filter(x => from ? ['do','on','nudge'].includes(x.role) : ['judge','last'].includes(x.role));
      assert.ok(receipts.length >= (from ? 2 : 1));
      const raw = readFileSync(join(desk.files['closed'], latest() + '.json'), 'utf8');
      if (check.includes('tool')) {
        assert.equal(attempts.length, check.endsWith('restored') ? 0 : 2);
        assert.ok(attempts.every(x => x.error));
        assert.match(receipts.at(-1)!.text, /ONLY_PUBLIC/);
      }
      assert.doesNotMatch(JSON.stringify([other, calls, logs, raw]), /NEVER_SEND_ANSWER|\bQ7\b/);
      return;
    }
    if (check.startsWith('spoken')) {
      const stop = t.mock.method(desk, 'stopAcross');
      const sent = Date.now() - 5000;
      const message = (text: string, priority = false) => a.run({
        type: 'send', text, to: ['claude'], priority, prefs: { ...prefs, autonomy: 'readonly' },
      }, false, sent);
      if (check === 'spoken absent') {
        await store.remove(dst.id);
        await send(a, 'Stop #2 and #99');
        assert.deepEqual(results, [{ error: 'absent' }, { error: 'absent' }]);
      } else if (check === 'spoken number' || check === 'spoken suggestion' || check === 'spoken card other') {
        const texts = check === 'spoken number' ? ['Stop #12', 'Stop next door', '12', '2 minutes', '#20'] :
          [askForChat ? 'Stop next door' : 'Describe #2'];
        for (const text of texts) await send(a, text);
        assert.equal(results.length, texts.length);
        assert.ok(results.every(r => r.error));
      } else {
        const relay = check === 'spoken relay', delayed = relay || check === 'spoken ahead';
        const newer = delayed || check === 'spoken card newer';
        if (relay || check === 'spoken card relay') adapters.claude.handsOver = false;
        await store.use(src, async () => {
          const waiting = delayed ? message('SENDER_WAIT') : undefined;
          if (delayed) {
            await until(() => calls.length === 1, 'sender busy');
            await message('Stop #2', !relay);
            assert.equal(a.queue.length, relay ? 1 : 0);
          }
          await store.use(dst, async () => {
            const target = b.run({ type: 'send', text: 'TARGET_WAIT', prefs, to: ['claude'] }, false, sent + (newer ? 1 : -1));
            await until(() => calls.some(c => c.text.includes('TARGET_WAIT')), 'target running');
            if (delayed) release();
            else await message(askForChat ? 'Stop next door' : check === 'spoken bare' ? '2' : check === 'spoken suffix' ? '2 號' : 'Stop #2');
            await until(() => !!results.length && !a.orch.running, 'stop received');
            assert.equal(stop.mock.callCount(), 1);
            assert.deepEqual(stop.mock.calls[0].arguments, [dst.id, sent]);
            assert.equal(results[0].state, newer ? 'newer' : 'stopped');
            assert.equal(aborted, newer ? 0 : 1);
            if (relay || check === 'spoken card relay') assert.equal(calls.at(-1)!.agent, 'codex');
            if (check === 'spoken stop') assert.deepEqual(results[1], results[0]);
            if (newer) b.orch.halt();
            await target;
          });
          await waiting;
        });
      }
      if (check === 'spoken card') {
        await send(a, 'Stop a different chat');
        assert.ok(results[1].error, 'a new request cannot borrow the previous form');
        assert.equal(stop.mock.callCount(), 1);
      }
      if (results[0]?.error) assert.equal(stop.mock.callCount(), 0);
      assert.equal(cards().length, 0);
      assert.equal((await desk.files.list()).length, 0);
      return;
    }
    if (check.startsWith('across')) {
      const relay = check === 'across newer' || check === 'across relay';
      const cutoff = Date.now();
      const post = (text: string, at: number) => b.run({ type: 'send', text, prefs, to: ['claude'] }, false, at);
      await store.use(dst, async latestChat => {
        if (latestChat !== dst) b.orch.load(latestChat);
        const first = post(relay ? 'RELAY' : 'OLD', cutoff - 10);
        await until(() => count('local') === 1, 'old task running');
        if (check === 'across newer') await post('NEW', cutoff + 1);
        if (relay) {
          release();
          await until(() => count('local') === 2, 'relay or new message');
          if (check === 'across newer') {
            assert.ok(b.queue[0].handoff && b.queue[0].at < cutoff);
            assert.equal(await desk.stopAcross(dst.id, cutoff), 'newer');
            assert.equal(b.queue.length, 0);
            assert.equal(aborted, 0);
            b.orch.halt();
          } else {
            assert.equal(calls[1].agent, 'codex');
            assert.equal(await desk.stopAcross(dst.id, cutoff), 'stopped');
            assert.equal(ended, 1);
          }
        } else {
          await post('NEVER', cutoff);
          // The job arrives after the click but before the receiving window handles it.
          if (check === 'across future') await delay(10);
          await send();
          const id = latest();
          await until(() => desk.view(dst.id).queue.some(q => q.id === id), 'incoming queue');
          const pressed = check === 'across future' ? cutoff : Date.now();
          await post('NEW', pressed + 1);
          if (check === 'across save') {
            const fail = t.mock.method(desk.files, 'change', async () => { throw new Error('disk error'); });
            assert.equal(await desk.stopAcross(dst.id, pressed), 'pending');
            fail.mock.restore();
            await desk.action(src.id, id, 'withdraw');
          } else {
            assert.equal(await desk.stopAcross(dst.id, pressed), 'stopped');
            assert.equal((await desk.files.read(id))?.end, check === 'across future' ? undefined : 'withdrawn');
          }
          assert.equal(ended, 1, 'the original CLI has exited');
          await until(() => count('local') === 2, 'new message running', 1000);
          assert.ok(b.orch.running && calls.at(-1)!.text.includes('NEW'));
          assert.equal(aborted, 1);
          release();
        }
        await first;
        await until(() => !b.orch.running, 'target settled');
        await b.flush();
      });
      if (!relay) await archived(latest());
      assert.deepEqual(calls.map(x => x.role), relay ? ['local','local'] : check === 'across future'
        ? ['local','send','local','do','last'] : ['local','send','local']);
      return;
    }
    if (check === 'history' || check === 'orphan') {
      const { jobId } = await import('../host/jobFiles');
      const shared = store.shared!;
      await desk.files.ready;
      await delay(200);
      const scans = t.mock.method(shared as any, 'scan');
      const notify = t.mock.method(desk, 'notify', no);
      for (let i = 0; i < (check === 'history' ? 100 : 1); i++) {
        const message = 'missing-' + i, id = jobId(src.id, message, dst.id);
        const at = Date.now();
        await desk.files.create({ id, at, since: at, rev: 1, v: 1, state: 'sent', kind: 'work', task: 'x', quote: 'Send #2',
          from: { chat: src.id, number: 1, name: 'Source', member: 'claude', message, reply: 'claude', window: store.windows!.id },
          to: { chat: dst.id, number: 2, name: 'Target' }, wake: 'go', turns: {}, fails: [],
          count: { runs: 0, proposals: 0, replies: 0, questions: 0, nudges: 0, judges: 0, probes: 0 } });
        if (check === 'orphan') {
          await desk['scan']();
          await delay(150);
          await desk['scan']();
          assert.equal((await desk.files.read(id))?.state, 'sent');
          assert.equal(calls.length, 0);
          return;
        }
        await desk.files.change(id, j => ({ ...j, state: 'closed', end: 'withdrawn', ended: at }));
        await desk.files.archive(id);
      }
      await delay(200);
      assert.equal(scans.mock.callCount(), 0);
      notify.mock.restore();
      writeFileSync(join(shared.dir, 'probe.json'), '{}');
      await until(() => scans.mock.callCount(), 'history control');
      await delay(150);
      const control = scans.mock.callCount();
      const saves = t.mock.method(store, 'save');
      const writes = (id: string) => saves.mock.calls.filter(x => x.arguments[0].id === id).length;
      await send(a, 'BASE');
      await send(b, 'BASE', 'codex');
      await send(a, 'BASE');
      await delay(200);
      const base = [writes(src.id), writes(dst.id)];
      saves.mock.resetCalls();
      scans.mock.resetCalls();
      let maxFrom = 0, maxTo = 0;
      for (let i = 0; i < 20; i++) {
        const from = writes(src.id), to = writes(dst.id);
        await send();
        await archived(latest());
        maxFrom = Math.max(maxFrom, writes(src.id) - from - base[0]);
        maxTo = Math.max(maxTo, writes(dst.id) - to - base[1]);
      }
      await delay(200);
      const total = saves.mock.callCount();
      t.diagnostic(JSON.stringify({ control, base, total, scans: scans.mock.callCount(), maxFrom, maxTo }));
      assert.deepEqual([count('do'), count('last')], [20, 20]);
      assert.ok(maxFrom <= 2 && maxTo <= 1);
      assert.ok(scans.mock.callCount() <= total);
      return;
    }
    if (check === 'stop late' || check === 'stop take' || check === 'stop tab' || check === 'stop across') {
      tryTake = check === 'stop take';
      const forbidden = tryTake ? t.mock.method(desk, 'stopAcross') : undefined;
      await send();
      const id = latest();
      await until(() => count(tryTake ? 'take' : 'do'), 'waiting for the abort signal');
      if (forbidden) {
        assert.equal(attempts.length, 3);
        assert.ok(attempts[0].error && attempts[1].error);
        assert.equal(forbidden.mock.callCount(), 0);
      }
      // Delay receipt, not the sender. The card must not promise a stop before the adapter exits.
      const blocked = check === 'stop late' ? t.mock.method(desk as any, 'acknowledge', async () => {}) : undefined;
      if (check === 'stop tab') await desk.close(dst.id);
      else if (check === 'stop across') {
        assert.equal(await desk.stopAcross(dst.id, Date.now()), 'stopped');
        assert.equal(ended, 1);
      }
      else await desk.action(src.id, id, 'stop');
      if (blocked) {
        await until(() => desk.view(src.id).jobs[id]?.state === 'nostop', 'five unacknowledged stops', 16000);
        assert.equal(aborted, 0);
        blocked.mock.restore();
        await desk['scan']();
        await until(() => aborted, 'receipt after retries');
        await delay(4500);
        assert.equal(ended, 0);
        assert.equal(desk.view(src.id).jobs[id].state, 'stopping');
        assert.ok(!(await desk.files.read(id))?.end);
      }
      await archived(id);
      assert.equal(ended, 1);
      const job = (await desk.files.read(id))!;
      assert.equal(job.end, 'stopped');
      assert.equal(job.stop?.by, check === 'stop tab' ? 'tab' : check === 'stop across' ? 'there' : 'card');
      assert.deepEqual(calls.map(c => c.role), tryTake ? ['send', 'do', 'judge', 'take'] : ['send', 'do']);
      await reopen([id]);
      return;
    }
    if (check === 'stop') {
      const times: number[] = [], ids: string[] = [];
      for (let i = 1; i <= 10; i++) {
        await send();
        const id = latest();
        ids.push(id);
        await until(() => count('do') === i, 'started');
        const start = performance.now();
        // Taking it back a moment too late, when it has just begun, stops it as well.
        await desk.action(src.id, id, i === 10 ? 'withdraw' : 'stop');
        await until(() => aborted > start, 'adapter abort');
        times.push(Math.ceil(aborted - start));
        if (ended < i) assert.ok(!(await desk.files.read(id))?.end);
        await archived(id);
        assert.equal(ended, i);
        assert.equal((await desk.files.read(id))?.end, 'stopped');
      }
      t.diagnostic('Abort latency in ms ' + times.join(', '));
      hold();
      await send();
      const id = latest();
      await until(() => desk['jobs'].some(j => j.id === id && j.state === 'queued'), 'queued');
      await desk.action(src.id, id, 'withdraw');
      b.queue.shift();
      await archived(id);
      assert.equal((await desk.files.read(id))?.end, 'withdrawn');
      assert.deepEqual([count('do'), count('judge'), count('last')], [10, 0, 0]);
      await reopen([...ids, id]);
      return;
    }
    if (check === 'permissions') {
      a.usePrefs({ ...prefs, autonomy: 'readonly' });
      for (const text of ['Send #2', 'Send Target', 'Send 隔壁', 'Send #20 做完了，請隔壁開始', 'Send #3 做完了，請隔壁開始']) {
        files.forEach(f => writeFileSync(f, 'unchanged'));
        await send(a, text);
        await archived(latest());
        assert.equal(readFileSync(files[0], 'utf8'), 'unchanged');
        assert.equal(readFileSync(files[1], 'utf8') !== 'unchanged', text === 'Send #2');
        if (text !== 'Send #2') assert.equal(results.at(-3).chats[0].number, 2);
        assert.equal(b.prefs.autonomy, 'full');
        await send(b, 'OTHER_WORK', 'codex');
        assert.match(readFileSync(files[1], 'utf8'), /OTHER_WORK/);
      }
      assert.equal(count('do'), 5);
      await send(a, 'Send #20');
      assert.equal(results.at(-1).error, 'absent');
      assert.equal(cards().at(-1)?.number, 20);
      assert.equal(cards().at(-1)?.view?.state, 'absent');
      const shown = cards().length;
      await send(a, 'Send #1');
      assert.match(results.at(-1).error, /this chat/);
      assert.equal(cards().length, shown, 'its own number needs no card');
      assert.equal(count('do'), 5);
      tryTake = true;
      await send();
      await archived(latest());
      assert.match(attempts[0].error, /retry/);
      assert.equal(count('take'), 0);
      assert.equal(readFileSync(files[0], 'utf8'), 'unchanged');
      return;
    }
    if (check === 'route') {
      named = true;
      hold();
      const quote = 'Send #2 @all';
      await send(a, quote);
      assert.match(results[0].error, /chat.*task.*mode.*after/);
      await until(() => desk['jobs'].some(j => j.hold === 'queue'), 'queued before access change');
      b.usePrefs({ ...prefs, autonomy: 'readonly' });
      b.queue.shift();
      desk.notify();
      await archived(latest());
      const p = prompts();
      const expected = p.jobDo(p.userTag, '#1 Source', quote, agentName('claude'), task, undefined, '') +
        '\n' + p.jobDeliver(p.userTag, '#1', false);
      assert.deepEqual(calls.filter(x => x.role === 'do'), [{ role: 'do', text: expected, agent: 'claude', access: 'readonly' }]);
      assert.equal(b.prefs.autonomy, 'readonly');
      return;
    }
    if (check.startsWith('original')) {
      const first = send(b, 'FIRST_GOAL', 'codex');
      await until(() => count('local') === 1, 'first goal');
      await send();
      await until(() => desk['jobs'].some(j => j.of?.text === 'FIRST_GOAL'), 'bound before queueing');
      await b.run({ type: 'send', text: 'SECOND_GOAL', to: ['claude'], prefs });
      release();
      await first;
      await archived(latest());
      assert.deepEqual(calls.map(c => c.role), ['local', 'send', 'local', 'do', originalFails ? 'judge' : 'last']);
      assert.equal(outcomes.get('SECOND_GOAL'), 'SECOND_OK');
      assert.match(calls.at(-1)!.text, originalFails ? /FIRST_ERROR/ : /FIRST_OK/);
      assert.doesNotMatch(calls.at(-1)!.text, /SECOND_OK/);
      return;
    }
    let checks = 0;
    if (check === 'save') t.mock.method(store, 'saveStatus', (id: string) =>
      id === dst.id && sent && checks++ < 2 ? 'failed' : undefined);
    await send();
    const id = latest();
    if (check === 'draft') {
      await reopen([id], true);
      await send(sessions[0], '繼續');
      await desk['scan']();
      assert.equal((await desk.files.read(id))?.state, 'draft');
      await desk.action(src.id, id, 'decline');
      await archived(id);
      await reopen([id]);
      assert.equal(count('do'), 0);
      return;
    }
    if (check === 'retry queued') {
      await until(() => desk['jobs'].some(j => j.count.runs === 1 && j.hold === 'queue'), 'queued retry');
      await desk.action(src.id, id, 'stop');
      b.queue.shift();
      await archived(id);
      assert.equal((await desk.files.read(id))?.end, 'stopped');
      assert.deepEqual(calls.map(c => c.role), ['send', 'do', 'judge']);
      await reopen([id]);
      return;
    }
    if (check === 'save') {
      await until(() => sent, 'reported before exit');
      assert.equal(count('last'), 0);
      release();
    }
    const unwatched = check.startsWith('unwatch');
    if (unwatched) {
      await until(() => count('do'), 'start before unwatch');
      await desk.action(src.id, id, 'unwatch');
      release();
    }
    await archived(id);
    if (check === 'save') assert.ok(checks >= 3);
    const job = (await desk.files.read(id))!;
    assert.equal(job.end, failed ? 'failed' : 'done');
    if (failed) assert.equal(job.fails[0].why, 'exit');
    assert.deepEqual([count('do'), count('judge'), count('last')], [1, Number(failed && !unwatched),
      Number(!failed && !unwatched && after === 'go')]);
    await reopen([id]);
  });
}

for (const scenario of ['integrate', 'tell', 'disconnect', 'secret', 'silent', 'error', 'queued loss', 'running loss', 'two windows',
  'direct answer','direct named','direct team','direct missing','direct replaced','direct lost','direct blocked',
  'direct error','direct silent','direct quota','direct exhausted','direct old','direct mute','direct waiting',
  'direct next','direct failed next','direct background','direct duplicate','direct no memory',
  'direct busy','direct silent twice','direct interrupted quota','direct missing next','direct nudge quota',
  'later immediate','later card','later cancel','later words','later queue','later relay','later wake','later timer',
  'later talk','later talk deferred','later talk interrupted','later talk failure','later talk stop','later talk cancel','later talk review','later talk unsaved',
  'fresh direct','fresh both','fresh draft','fresh secret','fresh archive','fresh immediate','fresh readonly','fresh save','fresh create',
  'group exhausted','group success','talk text','talk no reply','talk lost','talk remind twice','talk close source',
  'draft replace','draft revise','draft keep','draft failed','paused many','paused short','ask close source',
  'source observer','join idle','retry extra after','retry extra why','retry extra member',
  'group fast','group mixed','group missing','group tell','group take','group unwatch',
  'talk defaults','talk take','talk hints','correction','correct again',
  'talk agree','talk theirs','talk ours','talk twice','talk half','talk stop','talk retry','talk overlap','talk once','talk peer retry',
  'talk remove','talk remove idle',
  'draft send','draft decline','draft close','paused before','paused ready','paused half','paused other','paused stop','paused last','paused own',
  'join running','join retry','join taking','join swap','join same','join forward','join missed','join other','join before','join stop',
  'parts ok','parts fail','parts rotate','parts switch','parts session','parts forget','parts take',
  'ask live','ask idle','ask lost','ask limit','ask stop','ask human',
  'pass disabled','pass text','pass missing','pass ordinary','pass twice',
  'stop', 'unwatch', 'unsaved', 'no source', 'busy 25s', 'result', 'readonly', 'phone', 'one speaker', 'old',
  'absent','offline','named','excluded','tab close','source close','stop there','follow up','reported crash','blocked','no speakers','first running','source secret','quota','clock','background','tell failure','no receipt','no watch failure',
  'numbered readonly','team stop','last stop','withdraw','waiting user','last relay','last relay readonly',
  'retry tell','retry stop','old readonly','no receipt readonly','judge twice','last unsent','retry take failed',
  'retry timeout','retry quota','retry test','retry blocker','no reporter','retry reload','judge declined','mine lost','never sent',
  'quota first','quota second','quota tied','quota stop','quota across','quota unknown','quota orphan','quota orphan late', 'retry once quota',
  'retry ok','third take','three failures','retry once','judge lost','last lost','nudge ok','lost before send','nudge lost','judge readonly',
  'team recovery', 'relay failure', 'relay delivered', 'empty once', 'turn stop', 'turn drop', 'result locked', 'result orphan',
  'observer closed', 'owner closed', 'take closed', 'restore sender', 'restore judge', 'no quota start',
  'retry default mode', 'retry default after', 'retry default once', 'retry default take', 'retry take task',
  'last priority','last queued','last fallback','edited files','team deliver','busy source','missing model'] as const) {
  test('hand-over host: ' + scenario, async t => {
    const { JobDesk } = await import('../host/jobDesk');
    const { ChatSession } = await import('../host/session');
    const { Router } = await import('../core/router');
    const { spawnSync } = await import('node:child_process');
    const { dir } = numberFixture(t);
    const before = { path: vscode.mock.workspaceDir, remote: vscode.env.remoteName };
    const project = scenario.startsWith('parts ') ? join(dir, 'repo') : dir;
    if (project !== dir) mkdirSync(project);
    vscode.mock.workspaceDir = project;
    vscode.env.remoteName = undefined;
    const context = { storageUri: vscode.Uri.file(join(dir, 'workspace')), globalStorageUri: vscode.Uri.file(join(dir, 'profile')),
      workspaceState: vscode.memento() } as any;
    const store = new ConversationStore(context, undefined, undefined, join(dir, 'shared'));
    const prefs: import('../core/types').Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'full', autopilot: false };
    const sessions: InstanceType<typeof ChatSession>[] = [];
    const warnings: string[] = [];
    let lookups = 0;
    const direct = scenario.startsWith('direct ');
    const reminderQuota = scenario === 'direct nudge quota';
    const directOut = scenario === 'direct exhausted' || scenario === 'direct interrupted quota';
    const noSession = scenario === 'direct missing' || scenario === 'direct missing next';
    const nextAfterAnswer = scenario.endsWith(' next');
    const fresh = scenario.startsWith('fresh ');
    if (fresh) {
      prefs.roles = { owner: 'codex' };
      prefs.models = { codex: 'specific-model' };
    }
    const desk = new JobDesk(store, () => sessions, () => {}, m => warnings.push(m), () => true, {
      refresh: async () => { lookups++; },
      background: scenario === 'offline' || scenario === 'direct background' ? () => { sessions.push(b); b.kind = 'background'; return b; } : fresh ? chat => {
        const known = sessions.find(s => s.orch.conversation.id === chat.id);
        if (known) return known;
        const bg = session();
        bg.kind = 'background';
        bg.orch.load(chat);
        sessions.push(bg);
        return bg;
      } : undefined,
    });
    t.after(async () => {
      desk.dispose();
      for (const s of sessions) s.orch.stop();
      await store.dispose();
      vscode.mock.workspaceDir = before.path;
      vscode.env.remoteName = before.remote;
    });
    await store.ready;
    const calls: { agent: string; task: string; access: string; tools: string[]; once: boolean }[] = [];
    const replies: any[] = [];
    const secrets = 'Q7 PRIVATE_VALUE';
    const relay = scenario.startsWith('last relay');
    const ahead = ['last priority','last queued','last fallback'].includes(scenario);
    const steering: string[] = [];
    let early: unknown, final: unknown;
    let release!: () => void;
    const wait = new Promise<void>(r => { release = r; });
    t.after(release);
    const adapters: Record<string, import('../core/types').AgentAdapter> = {};
    const no = () => {};
    let quotaDelay: number | undefined;
    const deps: import('../host/session').SharedDeps = {
      adapters, router: new Router(() => ({ classifier: 'heuristic', affinity: {}, models: {}, strengths: {} }), adapters, () => project),
      desk, log: { info: no, error: no }, cwd: () => project, available: () => ['claude', 'codex'], limits: () => ({}),
      onLimits: no, onRunEnd: no, onExhausted: (_, q) => { if (q) quotaDelay = q.until - Date.now() / 1000; },
      maxHandoffs: () => scenario === 'later talk deferred' ? 0 : scenario.startsWith('pass ') || later ? 2 : relay || scenario.startsWith('relay ') || scenario === 'last stop' ? 1 : 0, maxIterations: () => 1,
    };
    const session = () => new ChatSession('panel', prefs, deps, store, no, no, no);
    const sourceWrites = scenario === 'two windows' && t.mock.method(store, 'save');
    const restore = scenario === 'restore sender' || scenario === 'restore judge';
    const otherWindow = scenario === 'direct named' || /^(ask |join (?:swap|stop|missed|forward|taking))/.test(scenario) || restore || scenario === 'source observer' || scenario === 'observer closed' || scenario === 'owner closed' || scenario.startsWith('quota ') || ['queued loss','running loss','two windows','retry reload'].includes(scenario);
    const other = otherWindow ? new ConversationStore(context, undefined, undefined, join(dir, 'shared')) : store;
    await other.ready;
    const targetWrites = scenario === 'two windows' && t.mock.method(other, 'save');
    const a = session();
    const receiver = otherWindow ? new JobDesk(other, () => [b], () => {}, m => warnings.push(m), () => true, { refresh: async () => { lookups++; } }) : desk;
    const b: InstanceType<typeof ChatSession> = new ChatSession('panel', prefs, { ...deps, desk: receiver }, other, no, no, no);
    if (scenario === 'no speakers') b.usePrefs({ ...prefs, roles: { owner: 'codex' } });
    if (scenario.startsWith('team ')) b.usePrefs({ ...prefs, mode: 'team', roles: { lead: 'claude' } });
    sessions.push(a);
    if (!otherWindow) sessions.push(b);
    else t.after(async () => { receiver.dispose(); b.orch.stop(); await other.dispose(); });
    const src = a.orch.conversation, dst = b.orch.conversation;
    // This test expects full access. Legacy chats without saved preferences are covered by the controller tests.
    if (scenario === 'offline') dst.prefs = prefs;
    const group = scenario.startsWith('group ');
    const talk = scenario.startsWith('talk ');
    const draft = scenario.startsWith('draft ');
    const paused = scenario.startsWith('paused ');
    const later = scenario.startsWith('later ');
    const ordered = scenario.startsWith('later talk');
    const third = group || later || scenario === 'draft keep' ? session() : undefined;
    if (third) sessions.push(third);
    for (const c of sessions.concat(otherWindow ? [b] : []).map(s => s.orch.conversation)) {
      c.messages.push({ id: 'user', role: 'user', status: 'done', createdAt: 1, parts: [{ type: 'text', text: 'ORIGINAL' }] });
      const speakers = scenario === 'no speakers' || scenario === 'first running' ? [] :
        scenario === 'one speaker' || scenario === 'source secret' ? ['claude'] : ['claude','codex'];
      for (const agent of speakers) {
        c.messages.push({ id: agent, agent, role: 'agent', status: 'done', replyTo: 'user',
          createdAt: agent === 'claude' ? 2 : 3, parts: [{ type: 'text', text: agent + ' replied' }] });
      }
      if (direct && c === dst) {
        c.prefs = scenario === 'direct team' ? { ...prefs, mode: 'team', roles: { lead: 'claude' } } : prefs;
        b.usePrefs(c.prefs);
        c.sessions.claude = { id: 'native-claude', seen: 1 };
        if (!noSession) c.sessions.codex = { id: 'native-codex', seen: 2 };
      }
      if (fresh && c === dst) {
        // A team without a chosen lead falls back to the most recent speaker.
        c.prefs = scenario === 'fresh direct' ? { ...prefs, mode: 'team', roles: {} } : prefs;
        c.sessions.codex = { id: 'full', seen: 0, context: { used: 70, limit: 100, estimated: true } };
        c.sessions.claude = { id: 'unknown', seen: 0, context: { used: 100 } };
      }
      if (scenario === 'one speaker' && c === dst) {
        c.messages.at(-1)!.questions = [{ id: 'secret', status: 'answered',
          questions: [{ id: 'key', prompt: 'HIDDEN_Q', secret: true, multiple: false, allowOther: true, options: [] }],
          answers: { key: { options: [], text: 'HIDDEN_A' } } }];
      }
      await store.use(c, () => store.save(c, false));
      await store.numbers!.assign(c.id);
    }
    if (sourceWrites) sourceWrites.mock.resetCalls();
    await store.windows!.update(sessions.map(s => s.orch.conversation.id));
    if (otherWindow) {
      await other.refresh();
      await other.windows!.update([dst.id]);
    }
    const number = store.numbers!.get(dst.id)!;
    if (scenario.startsWith('old') || scenario === 'direct old') {
      const path = join(store.shared!.dir, 'collab', 'v1', 'windows', store.windows!.id + '.json');
      writeFileSync(path, JSON.stringify({ v: 1, chats: [src.id, dst.id] }));
    }
    if (scenario === 'unsaved' || scenario === 'no source') {
      const bad = scenario === 'unsaved' ? dst : src;
      t.mock.method(store, 'saveStatus', (id: string) => id === bad.id ? 'failed' : undefined);
    }
    if (scenario.startsWith('no receipt') || scenario === 'direct background' || scenario === 'direct mute') sessions.pop();
    if (scenario === 'direct replaced' || scenario === 'direct busy') b.queue.push({ type: 'send', at: Date.now(), id: 'busy', text: 'WAIT', prefs });
    if (scenario === 'waiting user' || scenario === 'direct waiting') dst.messages.at(-1)!.questions = [{
      id: 'pending', status: 'waiting', questions: [{ id: 'q', prompt: 'Continue?', options: [], multiple: false, allowOther: true }],
    }];
    if (scenario === 'withdraw') b.queue.push({ type: 'send', at: Date.now(), id: 'ahead', prefs, text: 'AHEAD' });
    if (scenario === 'offline') {
      sessions.pop();
      await store.windows!.update([], [dst.id]);
      assert.deepEqual(await store.windows!.read(), new Set());
      const tabs = await store.windows!.windows();
      assert.equal(tabs?.length, 1);
      assert.equal(tabs?.[0].jobs, true);
      assert.deepEqual(tabs?.[0].tabs, [dst.id]);
      await store.windows!.update([src.id], [src.id, dst.id]);
    }
    if (scenario === 'source secret') a.orch.questions.secrets.add('TASK-claude');
    const holdQuota = scenario.startsWith('quota ');
    let tick = 0;
    const now = Date.now;
    if (holdQuota || scenario === 'quota' || scenario === 'direct quota' || directOut || reminderQuota) t.mock.method(Date, 'now', () => now() + tick);
    const start = Date.now();
    const blocked = (seconds: number) => ({ updatedAt: start, exhausted: { until: start / 1000 + (scenario === 'quota unknown' ? 3600 : seconds),
      message: 'limit', unknown: scenario === 'quota unknown' || undefined } });
    if (scenario === 'quota' || scenario === 'no quota start' || scenario === 'direct quota') b.deps.limits = () => ({ codex: blocked(60) });
    if (fresh) {
      const peer = (await store.otherChats(src.id))!.find(x => x.number === number);
      assert.deepEqual(peer?.near, ['codex']);
      assert.equal(peer?.nearOwner, 'codex');
    }
    if (scenario === 'fresh secret') a.orch.questions.secrets.add('Login handoff');
    const reminders: boolean[] = [];
    const attempts: string[] = [];
    const openings: any[] = [];
    const archived = scenario === 'fresh archive';
    const phased = archived || scenario === 'fresh immediate';
    if (scenario === 'fresh save') {
      const status = store.saveStatus.bind(store);
      t.mock.method(store, 'saveStatus', (id: string) => [src.id, dst.id].includes(id) ? status(id) : 'failed');
    }
    if (scenario === 'fresh create') t.mock.method(desk.files, 'create', async () => { throw new Error('disk full'); });
    const quote = 'REQUEST #' + number + (scenario === 'readonly' ? '0' : '') + (scenario === 'team deliver' ? ' please @all' : ' please');
    const events: string[] = [];
    const retry = scenario === 'take closed' || scenario.startsWith('retry ') || ['third take','three failures','judge lost','last lost','nudge ok',
      'lost before send','nudge lost','judge readonly','no reporter','judge declined','mine lost','never sent','judge twice','last unsent'].includes(scenario);
    let started = 0, exited = 0;
    let usingLease = false;
    const edited: string[] = [];
    const once = scenario === 'correction' || scenario === 'empty once' || ['retry once quota','retry once','last unsent','disconnect','missing model','last relay readonly','unsaved','error','silent','running loss','reported crash','blocked','tell failure'].includes(scenario);
    const fromPeer = 'COUNTER because of the dependency';
    const preview = '你改資料表改版的設計書，PLAN.md 由 #1 改。';
    const mine = '改 PLAN.md 的順序，再改登入驗證的設計書';
    const remind = ['talk text','talk no reply','talk lost','talk remind twice'].includes(scenario);
    const noReply = scenario === 'talk no reply';
    const removes = scenario.startsWith('talk remove');
    const agrees = removes || ['talk defaults','talk agree','talk text','talk overlap','talk close source'].includes(scenario);
    const repeat = scenario === 'talk twice' || scenario === 'talk remind twice';
    const p = (await import('../core/prompts')).prompts();
    const markRuns: number[] = [];
    const receivedRoles: string[] = [];
    const errors: string[] = [];
    for (const agent of deps.available()) adapters[agent] = {
      id: agent, memberQuestions: !(agent === 'claude' && scenario === 'pass text'), standing: {}, detect: async () => ({ id: agent, installed: true }),
      handsOver: (agent === 'claude' && scenario === 'pass disabled' || scenario === 'pass twice') ? false : undefined,
      userQuestions: () => scenario === 'ask human' ? 'interactive' : undefined,
      forgets: () => scenario === 'parts forget' || scenario === 'direct no memory',
      async run(req, emit, signal) {
        const role = [...sessions, b].flatMap(s => s.orch.conversation.messages).reverse()
          .find(m => m.status === 'streaming' && m.agent === agent)?.jobRun?.role;
        if (scenario === 'lost before send' && role === 'do' && !started++ ||
            scenario === 'last unsent' && role === 'last' && !started++)
          return { ok: false, text: '', unsent: true, error: 'not spawned' };
        if (scenario === 'never sent' && role === 'do') {
          started++;
          return { ok: false, text: '', unsent: true, error: 'not spawned' };
        }
        // The stand-in reads stdin in a separate process. Count its receipts, not dispatch attempts.
        const child = spawnSync(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { windowsHide: true,
          input: JSON.stringify({ agent, task: req.turn?.task, access: req.autonomy, tools: req.memberTools, once: req.once }), encoding: 'utf8' });
        const received = JSON.parse(child.stdout);
        calls.push(received);
        const tool = (name: 'hand_over' | 'report_back', args: object) => new Promise<any>(resolve => {
          req.memberTool!(name, args, value => { resolve(value); return true; });
        });
        let text = 'ok';
        if (direct) {
          const hand = (args: object) => tool('hand_over', { chat: number, ...args });
          if (!role) {
            if (nextAfterAnswer) replies.push(await hand({ task: 'WRITE_TEST', when: 'later', member: 'codex' }));
            const ask = { mode: 'ask', task: 'WHY_INTEGER', member: scenario === 'direct team' ? undefined : 'codex' };
            replies.push(await hand(ask));
            if (scenario === 'direct duplicate') replies.push(await hand({ ...ask, task: 'SECOND' }));
            if (nextAfterAnswer) early = await hand({ start: true });
          } else if (role === 'last') {
            events.push('last');
            if (nextAfterAnswer) final = await hand({ start: true });
          } else if (role === 'do' && req.autonomy === 'full' && received.task.includes('WRITE_TEST')) {
            events.push('work');
            await tool('report_back', { status: 'done', text: 'TEST_ADDED' });
          } else {
            events.push(role);
            if (req.autonomy !== 'readonly' || req.sessionId !== 'native-' + agent) errors.push('wrong access or session');
            if (directOut && events.length === 1 || reminderQuota && events.length === 2) {
              if (scenario === 'direct interrupted quota') emit({ kind: 'text', delta: 'Looking it up…' });
              b.deps.limits = () => ({ codex: blocked(60) });
              return { ok: false, text: '', error: 'Individual quota reached. Resets in 1m.' };
            }
            if (scenario === 'direct lost') return { ok: false, text: '', sessionLost: true, error: 'session not found' };
            if (scenario === 'direct error') return { ok: false, text: '', error: 'connection interrupted', unsent: true };
            if (scenario !== 'direct silent twice' && (scenario !== 'direct silent' && !reminderQuota || role === 'nudge')) {
              const failed = scenario === 'direct blocked' || scenario === 'direct failed next';
              if (nextAfterAnswer) await wait;
              await tool('report_back', { status: failed ? 'blocked' : 'done', text: failed ? 'UNKNOWN' : 'INTEGER_REASON' });
              events.push('answered');
            }
          }
          emit({ kind: 'text', delta: text });
          return { ok: true, text, sessionId: req.sessionId ?? 'native-' + agent };
        }
        if (later) {
          const r = role ?? 'source', next = store.numbers!.get(third!.orch.conversation.id)!;
          receivedRoles.push(r);
          reminders.push(!!req.turn?.notes?.some(line => line.includes('hand_over') && line.includes('FIRST_SHARE')));
          const hand = (args: object) => tool('hand_over', args);
          const report = (status: string) => tool('report_back', { status, text: agent + '_OK' });
          const reject = async (args: object) => { if (!(await hand(args)).error) errors.push(r + ' allowed ' + JSON.stringify(args)); };
          if (r === 'source' && received.task.includes('RUNNING')) {
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
            return { ok: false, text: '', stopped: true };
          } else if (r === 'source' && received.task.includes('REQUEST') && !started++) {
            if (scenario === 'later wake') replies.push(await hand({ chat: next, task: 'EARLY', why: 'first', after: 'go' }));
            replies.push(await hand({ chat: number, task: 'FIRST_SHARE', after: 'go', member: 'codex',
              ...(ordered ? { mode: 'settle' } : { when: 'later' }) }));
            if (scenario === 'later immediate') {
              const now = await hand({ chat: number, start: true });
              replies.push(now);
              // Identical calls replay the receipt. A changed request must not start a second job.
              if (JSON.stringify(await hand({ chat: number, start: true })) !== JSON.stringify(now)) errors.push('receipt changed');
              await reject({ chat: number, start: true, task: 'TOO_LATE' });
            }
            if (scenario === 'later relay') text = '@codex check this';
            if (scenario === 'later timer') {
              emit({ kind: 'wake', at: Date.now() });
              await reject({ chat: number, start: false });
              replies.push(await hand({ chat: number, start: true }));
            }
          } else if (r === 'source' && agent === 'codex') {
            await reject({ chat: number, start: false });
            await reject({ chat: next, start: true });
            await reject({ chat: next, task: 'illegal' });
            text = '@claude review complete';
          } else if (r === 'source' && received.task.includes('OTHER')) {
            replies.push(await hand({ chat: number, task: 'OTHER', after: 'tell' }));
          } else if (r === 'source' && received.task.includes('SECOND')) {
            replies.push(await hand({ chat: number, task: 'SECOND', when: 'later' }));
          } else if (r === 'source' || r === 'last' && scenario === 'later wake' && !attempts.length) {
            attempts.push(r);
            if (r === 'last') await reject({ chat: number, start: false });
            replies.push(await hand(scenario === 'later words' ? { chat: number, start: false } :
              { chat: number, start: true, task: 'UPDATED' }));
          } else if (r === 'talk') {
            await reject({ chat: number, start: true });
            replies.push(await report('agree'));
          } else if (r === 'weigh') {
            await reject({ chat: number, start: true, task: 'incorrect' });
            replies.push(await hand({ task: 'OTHER_SIDE', mine: 'OUR_SIDE', when: 'later' }));
          } else if (r === 'mine') {
            await reject({ chat: number, start: true });
            if (scenario === 'later talk failure') return { ok: false, text: '', error: 'not ready' };
            if (scenario === 'later talk unsaved') t.mock.method(store, 'saveStatus', (id: string) => id === src.id ? 'failed' : undefined);
            const countMine = receivedRoles.filter(v => v === 'mine').length;
            if (agent === 'claude' && !(scenario === 'later talk review' && countMine === 1)) replies.push(await report('done'));
            if (scenario === 'later talk interrupted' || scenario === 'later talk deferred') {
              if (agent === 'codex') return { ok: false, text: '', error: 'review interrupted' };
              text = '@codex check now';
            }
            if (scenario === 'later talk review') {
              if (agent === 'codex') text = '@claude review complete';
              else if (countMine === 1) text = '@codex check now';
            }
            if (scenario.endsWith('stop') || scenario.endsWith('cancel') || scenario === 'later talk' ||
                scenario.endsWith('review') && agent === 'codex') {
              await Promise.race([wait, new Promise<void>(res => signal.addEventListener('abort', () => res(), { once: true }))]);
              if (signal.aborted) return { ok: false, text: '', stopped: true };
            }
          } else if (r === 'do') {
            await reject({ chat: number, start: true });
            replies.push(await report('done'));
          }
        } else if (fresh) {
          const r = req.once ? role! : 'source';
          receivedRoles.push(r);
          const args = { fresh: true, name: 'Login handoff', task: 'JOIN_BOTH', after: 'go' };
          if (r === 'do') {
            if (!(await tool('hand_over', args)).error) errors.push('recursive handoff');
            const merged = received.task.includes('JOIN_BOTH');
            if (archived && merged) await wait;
            await tool('report_back', { status: 'done', text: merged ? 'NEW_RESULT' : 'FIRST_RESULT' });
          } else if (r === 'source' && phased) {
            replies.push(await tool('hand_over', { chat: number, task: 'WRITE_B', member: 'codex', after: 'go' }));
          } else {
            if (r === 'source' && scenario === 'fresh draft')
              replies.push(await tool('hand_over', { mode: 'draft', chat: number, task: 'UNSENT', after: 'go' }));
            if (r === 'last' && !(await tool('hand_over', { chat: number, task: 'loop' })).error)
              errors.push('ordinary handover on wake');
            openings.push(await tool('hand_over', { ...args, task: args.task + (received.task.includes('FIRST_RESULT') ? ' SOURCE_A HANDOFF_B' : '') }));
          }
        } else if (group || draft || talk || paused) {
          const r = req.once ? role! : 'source';
          receivedRoles.push(r);
          const report = (status: string, text: string) => tool('report_back', { status, text });
          const block = () => Promise.race([wait, new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))]);
          if (r === 'source') {
            if (draft && received.task.includes('APPROVE')) {
              replies.push(await tool('hand_over', { chat: scenario === 'draft keep' ? store.numbers!.get(third!.orch.conversation.id) : number,
                task: 'UPDATED', after: 'go', ...(scenario === 'draft revise' && { mode: 'draft' }) }));
            } else if (draft && !received.task.includes('REQUEST')) {
              if (!(await tool('hand_over', { chat: number, task: 'FIRST_SHARE', why: 'continue' })).error)
                errors.push('fresh dispatch bypassed the draft');
            } else if (received.task.includes('REQUEST')) {
              replies.push(await tool('hand_over', { chat: number, task: 'FIRST_SHARE', after: 'go',
                member: 'codex', ...(draft ? { mode: 'draft' } : talk ? { mode: 'settle' } : {}),
                once: scenario === 'group missing' || scenario === 'talk once' }));
              if (third && group) {
                if (scenario === 'group fast') await until(() => desk['jobs'].some(j => j.state === 'ready'), 'first already ready');
                replies.push(await tool('hand_over', { chat: store.numbers!.get(third.orch.conversation.id), task: 'SECOND_SHARE',
                  why: 'third', after: scenario === 'group tell' ? 'tell' : 'go', member: 'codex' }));
              }
            }
          } else if (r === 'talk') {
            const m = dst.messages.filter(m => m.job?.what === 'proposal').at(-1);
            markRuns.push(m?.job?.view?.run ?? -1);
            const wrong = await report('done', 'NOT_A_PLAN');
            if (!wrong.error) errors.push('talk accepted done');
            if (scenario === 'talk hints') {
              const bad = await tool('report_back', { status: 'agree', result: 'wrong key' });
              for (const r of [wrong, bad]) if (!/status.*agree.*counter.*text.*files/.test(r.error)) errors.push('missing report fields');
            }
            if (scenario === 'talk lost') return { ok: false, error: 'proposal interrupted', text: '' };
            if (remind) text = '同意，就照這個順序。';
            else replies.push(await report(agrees ? 'agree' : 'counter', fromPeer));
          } else if (r === 'nudge') {
            if (!received.task.includes('status: agree')) errors.push('wrong reminder');
            if (!(await report('done', 'NOT_A_PLAN')).error) errors.push('reminder accepted done');
            if (noReply) text = 'PLAIN_SECOND';
            else replies.push(await report(agrees ? 'agree' : 'counter', fromPeer));
          } else if (r === 'weigh') {
            const invalid = await tool('hand_over', { take: true });
            if (!invalid.error) errors.push('weigh accepted take');
            if (scenario === 'talk hints') {
              const bad = await tool('report_back', { status: 'done', result: 'x' });
              if (!/mode.*task.*mine.*theirs/.test(invalid.error)) errors.push('missing weigh fields');
              if (!bad.error) errors.push('judge allowed to deliver');
            }
            const counter = !agrees && !noReply;
            if (!received.task.includes(p.jobWeigh(markRuns.length < 2, counter))) errors.push('wrong decision prompt');
            if (repeat) {
              const next = await tool('hand_over', { mode: 'settle', task: 'PROPOSAL_TWO' });
              if (markRuns.length === 1) { replies.push(next); return { ok: true, text: 'second proposal' }; }
              if (!next.error) errors.push('third proposal');
            }
            const decision = { mode: 'do', task: scenario === 'talk overlap' ? preview :
              scenario === 'talk theirs' ? '照你的排法，先改 other.ts' : 'OURS Edit other.ts',
              mine: scenario === 'talk remove idle' ? undefined : scenario === 'talk overlap' ? mine : 'Edit PLAN.md' };
            if (removes) {
              // The receiving chat turns to other work before the order is final.
              await until(() => !desk['launching'].has(dst.id), 'proposal turn over');
              b.queue.push({ type: 'send', at: Date.now(), id: 'ahead', text: 'WAIT', prefs });
            }
            const choice = counter ? { theirs: scenario === 'talk theirs' } : {};
            if (counter && !(await tool('hand_over', decision)).error) errors.push('missing explicit choice');
            if (noReply && !(await tool('hand_over', { ...decision, theirs: true })).error) errors.push('no counter to accept');
            if (scenario === 'talk defaults') {
              for (const wrong of [{ member: 'claude' }, { chat: number + 1 }, { mode: 'result' }])
                if (!(await tool('hand_over', { ...decision, ...wrong })).error) errors.push('retargeted');
              replies.push(await tool('hand_over', { ...decision, member: 'codex', why: 'same job', once: true, theirs: false }));
              return { ok: true, text: 'agreed' };
            }
            if (scenario === 'talk overlap' && !(await tool('hand_over',
                { ...decision, ...choice, mine: preview })).error) errors.push('identical shares');
            replies.push(await tool('hand_over', { ...decision, ...choice }));
          } else if (r === 'mine') {
            if (removes || scenario === 'talk stop' || scenario === 'talk close source') await block();
            if (signal.aborted) return { ok: false, text: '', stopped: true };
            if (scenario === 'talk half' || scenario === 'talk once') {
              await until(() => desk['jobs'].some(j => j.report?.status === 'done'), 'peer finished first');
              return { ok: false, text: '', error: 'unfinished here' };
            }
            if (scenario === 'talk retry' && !started++) return { ok: false, text: '', error: 'interrupted here' };
            replies.push(await report('done', 'MINE_OK'));
          } else if (r === 'do') {
            const second = received.task.includes('SECOND_SHARE');
            if (scenario === 'talk stop' || scenario === 'talk close source' || scenario === 'group unwatch' && second) await block();
            if (signal.aborted) return { ok: false, text: '', stopped: true };
            if (!second && scenario === 'group exhausted') return { ok: false, text: '', error: 'out of attempts' };
            if (second && scenario === 'group mixed') {
              req.inbox!.writeMember = async value => { steering.push(value); return 'adopted'; };
              replies.push(await report('question', 'QUESTION_THREE'));
              await until(() => steering.length, 'peer got answer');
            }
            if (!second && ['group missing','group take','group mixed','talk peer retry','talk take'].includes(scenario) && !started++)
              return { ok: false, text: '', error: 'first failed' };
            if (scenario === 'group mixed')
              await until(() => receivedRoles.includes(second ? 'judge' : 'answer'), 'other job handled before this one ends');
            replies.push(await report('done', second ? 'THREE_OK' : 'TWO_OK'));
          } else if (r === 'answer') replies.push(await report('answer', 'ANSWER_THREE'));
          else if (r === 'judge') replies.push(await tool('hand_over', scenario === 'group take' || scenario === 'talk take' ?
            { take: true } : { task: 'RETRY_FIRST' }));
          else if (r === 'take') replies.push(await report('done', 'TAKEN_OK'));
          if (signal.aborted) return { ok: false, text: '', stopped: true };
        } else if (scenario.startsWith('pass ') && !req.once) {
          if (!events.length) {
            if (scenario === 'pass missing') req.inbox!.memberReady = Promise.resolve(false);
            text = '@codex please relay';
          } else if (events.length === 1 && scenario === 'pass twice') text = '@claude please relay';
          else replies.push(await tool('hand_over', { chat: number, task: 'FORWARDED' }));
          events.push(agent);
        } else if (scenario.startsWith('join ') && !req.once && !received.task.includes('REQUEST')) {
          events.push('ordinary');
        } else if (req.once && (scenario.startsWith('join ') || scenario.startsWith('parts ') || scenario.startsWith('ask '))) {
          events.push(role!);
          const report = (status: string, detail: string) => tool('report_back', { status, text: detail });
          const listen = () => {
            req.inbox!.writeMember = async value => { if (scenario === 'join missed') return 'unconfirmed'; steering.push(value); return 'adopted'; };
          };
          const pause = () => Promise.race([wait, new Promise<void>(r => signal.addEventListener('abort', () => r(), { once: true }))]);
          if (role === 'read') {
            if (scenario === 'parts rotate')
              return { ok: true, text: 'read', sessionId: 'different-' + events.length };
            if (scenario === 'parts fail' && received.task.includes('SECOND_PART'))
              return { ok: false, text: '', error: 'missing chunk' };
          } else if (role === 'do') {
            if (scenario.startsWith('ask ')) {
              listen();
              early = await report('question', 'ASK_FIRST');
              if (scenario === 'ask live' || scenario === 'ask close source' || scenario === 'ask limit') {
                await until(() => steering.length, 'answer in active run');
                if (scenario === 'ask limit') {
                  await until(() => desk['jobs'].some(x => x.ask?.delivered), 'first answer committed');
                  replies.push(await report('question', 'ASK_SECOND'));
                  await until(() => steering.length === 2, 'second answer received');
                  await until(() => desk['jobs'].some(x => x.ask?.text === 'ASK_SECOND' && x.ask.delivered), 'second receipt');
                  final = await report('question', 'ASK_THIRD');
                }
                replies.push(await report('done', 'DELIVERED'));
              } else if (scenario === 'ask stop') await pause();
            } else if (scenario === 'join retry' && events.length === 1) {
              return { ok: false, text: '', error: 'failed before retry' };
            } else if (['join same','join other','join running','join retry'].includes(scenario)) {
              listen();
              await pause();
              if (scenario === 'join same') final = await report('same', 'ADDENDUM');
              replies.push(await report('done', 'DELIVERED'));
            } else {
              if (scenario.startsWith('parts ')) await pause();
              if (['parts ok','parts fail','parts rotate','parts forget'].includes(scenario)) replies.push(await report('done', 'DELIVERED'));
              else return { ok: false, text: '', error: 'failed before retry' };
            }
          } else if (role === 'answer') {
            if (scenario === 'ask stop' || scenario === 'ask close source') await pause();
            else if (scenario === 'ask lost') return { ok: false, text: '', error: 'broken session' };
            else {
              let answer = 'ANSWER_ONLY';
              if (scenario === 'ask human') {
                const reply = await new Promise<string>(resolve => {
                  const finish = req.askUser!([{ id: 'decision', prompt: 'Change requirements?', options: [],
                    multiple: false, allowOther: true }], value => {
                    resolve(JSON.stringify(value));
                    queueMicrotask(() => finish(true));
                    return true;
                  });
                });
                if (!reply.includes('USER_DECISION')) throw new Error('Missing user answer');
                answer = JSON.parse(reply).answers.decision.text;
              }
              replies.push(await report('answer', answer));
            }
          } else if (role === 'on') {
            replies.push(await report('done', 'AFTER_ANSWER'));
          } else if (role === 'judge') {
            if (scenario === 'join before' || scenario === 'join idle') await pause();
            if (scenario === 'parts switch') a.deps.limits = () => ({ claude: blocked(300) });
            final = await tool('hand_over', scenario === 'join retry' ? { task: 'RETRY' } : { take: true });
          } else if (role === 'take') {
            if (scenario.startsWith('join ')) {
              listen();
              await pause();
              if (signal.aborted) {
                if (scenario === 'join swap') await new Promise(r => setTimeout(r, 5000));
                events.push('exited');
                return { ok: false, text: '', stopped: true };
              }
              if (scenario === 'join forward') final = await report('same', 'SWITCH_NOW');
            }
            replies.push(await report('done', 'TAKEN'));
          } else if (role === 'his') {
            if (scenario === 'join idle') text = 'THE_TIME';
            else if (scenario === 'join forward' || scenario === 'join missed') final = await report('same', 'SUPPLEMENT');
            else {
              if (scenario === 'join swap' || scenario === 'join stop') {
                final = await report('swap', 'SWITCH');
                if (!final || !(final as any).yours) return { ok: true, text: 'waiting' };
                events.push('editing');
              }
              replies.push(await report('done', 'HIS_RESULT'));
            }
          }
          if (scenario === 'parts session' && role === 'judge')
            return { ok: true, text: 'taking', sessionId: 'replacement' };
        } else if (!req.once) {
          if (runningFirst && received.task.includes('AHEAD')) await wait;
          if (scenario !== 'phone' && received.task.includes('REQUEST')) {
            if (scenario === 'clock') emit({ kind: 'wake', at: Date.now() });
            if (scenario === 'background') emit({ kind: 'turn', ended: false });
            if (['readonly','one speaker','no speakers'].includes(scenario)) replies.push(await tool('hand_over', {}));
            replies.push(await tool('hand_over', { once, chat: scenario === 'absent' ? 121 : number,
              member: scenario === 'named' ? 'claude' : scenario === 'excluded' ? 'gemini' : scenario === 'quota' || scenario === 'no quota start' || holdQuota ? 'codex' : undefined,
              task: scenario === 'result' ? undefined : 'TASK-' + agent + ' @all',
              after: (holdQuota || scenario.startsWith('tell') || scenario === 'retry tell') ? 'tell' : 'go', mode: scenario === 'result' ? 'result' : 'do',
              ...(scenario === 'readonly' && { why: 'matching title' }) }));
          }
        } else if (restore) {
          events.push(role!);
          if (role === 'do') {
            await wait;
            if (scenario === 'restore judge' && events.length === 1) return { ok: false, text: '', error: 'lost' };
            replies.push(await tool('report_back', { status: 'done', text: 'WORK' }));
          } else if (role === 'judge') replies.push(await tool('hand_over', { task: 'retry' }));
        } else if (scenario === 'no quota start' || scenario === 'empty once') {
          events.push(role!);
          if (role === 'do') return { ok: false, text: '', error: 'Individual quota reached. Resets in 1h.' };
        } else if (scenario.startsWith('turn ')) {
          events.push(role!);
          if (role === 'do') {
            req.inbox!.interrupt = async () => ({ ok: true });
            emit({ kind: 'background', id: 'shell', status: 'running', description: 'tests' });
            await wait;
            emit({ kind: 'background', id: 'shell', status: 'completed' });
            text = 'background finished';
          }
        } else if (scenario.startsWith('relay ')) {
          if (role === 'do' && agent === 'codex') {
            if (scenario === 'relay delivered') replies.push(await tool('report_back', { status: 'done', text: 'WORK' }));
            text = '@claude please check';
          } else if (role === 'do') return { ok: false, text: '', error: 'relay disconnected' };
          events.push(role!);
        } else if (retry && role) {
          events.push(role);
          const times = events.filter(r => r === role).length;
          if (role === 'judge') {
            if (scenario === 'judge twice' || scenario === 'judge lost' && times === 1) return { ok: false, error: 'judge lost', text: '' };
            if (scenario === 'judge declined') return { ok: true, text: 'Cannot resolve' };
            if (scenario === 'retry reload') {
              receiver.dispose();
              await other.dispose();
              const replacement = session();
              replacement.orch.load((await store.readSaved(dst.id))!);
              sessions.push(replacement);
              await store.windows!.update([src.id, dst.id]);
            }
            if (scenario === 'third take' && times === 2) {
              // Even a committed decision must wait for the old execution lease to be released.
              const releaseRun = await desk.files.run((await desk.files.list())[0].id);
              if (!releaseRun) throw Error('unexpected lease');
              usingLease = true;
              setTimeout(() => { usingLease = false; releaseRun(); desk.notify(); }, 350);
            }
            replies.push(await tool('hand_over', { chat: number + 1, task: 'WRONG' }));
            if (scenario === 'judge readonly') replies.push(await tool('hand_over', { take: true }));
            const taking = times === 2 && ['third take','three failures'].includes(scenario) || scenario === 'retry take failed' && times === 1;
            const defaults = scenario === 'retry default mode' ? { mode: 'do' } : scenario === 'retry default after' ? { after: 'go' } :
              scenario === 'retry extra after' ? { after: 'tell' } : scenario === 'retry extra why' ? { why: 'already chosen' } :
              scenario === 'retry extra member' ? { member: 'codex' } :
              scenario === 'retry default once' ? { once: false } : scenario === 'retry default take' ? { take: false } : {};
            if (scenario === 'retry extra member') {
              if (!(await tool('hand_over', { task: 'RETARGET', member: 'claude' })).error) errors.push('reassigned');
            }
            if (scenario === 'retry default mode') replies.push(await tool('hand_over', { mode: 'result', task: 'WRONG' }));
            replies.push(await tool('hand_over', taking || scenario === 'take closed' ? { take: true } :
              { task: 'RECHECK', ...defaults, ...(scenario === 'retry take task' && { take: true }) }));
            if (scenario === 'retry stop') {
              await desk.action(src.id, (await desk.files.list())[0].id, 'stop');
              return { ok: false, text: '', stopped: true };
            }
          } else if (role === 'last') {
            if (scenario === 'last lost' && times === 1) return { ok: false, error: 'interrupted', text: '' };
          } else if (role === 'mine') {
            if (times === 1) return { ok: false, error: 'own work interrupted', text: '' };
            replies.push(await tool('report_back', { status: 'done', text: 'OWN' }));
          } else if (role === 'do' || role === 'take' || role === 'nudge') {
            if (role === 'take') events.push(usingLease ? 'concurrent' : 'ended=' + exited);
            if (role === 'take' && scenario === 'take closed') await desk.close(dst.id);
            if (role === 'do' && times === 1 && scenario === 'mine lost') {
              const work = (await desk.files.list())[0];
              await desk.files.change(work.id, x => ({ ...x, settled: 'agreed', own: { state: 'waiting', task: 'OWN_TASK', runs: 0 } }));
              replies.push(await tool('report_back', { status: 'done', text: 'FINISHED' }));
            } else if (role === 'do' && times === 1 && scenario === 'no reporter') {
              req.inbox!.memberReady = Promise.resolve(false);
              text = 'ATTEMPT_FAILED';
            } else if (role === 'do' && times === 1 && scenario.startsWith('nudge')) text = 'forgot';
            else if (role === 'nudge' && scenario === 'nudge lost') return { ok: false, error: 'lost', text: '' };
            else if (role === 'do' && (times === 1 && !['last lost','lost before send','last unsent'].includes(scenario) ||
                     ['third take','three failures'].includes(scenario))) {
              emit({ kind: 'tool', name: 'Edit', id: 'one', detail: 'already.ts' });
              edited.push('already.ts');
              emit({ kind: 'text', delta: 'PARTIAL' });
              await new Promise(r => setTimeout(r, 20));
              exited++;
              if (scenario === 'retry blocker') {
                replies.push(await tool('report_back', { status: 'blocked', text: 'ATTEMPT_FAILED' }));
                return { ok: true, text: 'PARTIAL' };
              }
              const reason = scenario === 'retry quota' || scenario === 'retry once quota' ? 'Individual quota reached. Resets in 1m.' :
                scenario === 'retry timeout' ? 'timed out' : scenario === 'retry test' ? 'test failed' : 'exit';
              return { ok: false, error: 'ATTEMPT_FAILED ' + reason, text: '' };
            } else if (scenario === 'retry take failed' && role === 'take') return { ok: false, text: 'PARTIAL', error: 'ATTEMPT_FAILED' };
            else if (scenario === 'three failures') return { ok: false, error: 'THIRD_FAILED', text: '' };
            else {
              if (times > 1 && !/quota|額度|лимит|do not (?:repeat|redo)|不要重做|не повторяй|не переделывай/i.test(received.task)) edited.push('already.ts');
              replies.push(await tool('report_back', { status: 'done', text: 'FINISHED' }));
            }
          }
        } else if (role === 'take') {
          events.push('take');
          replies.push(await tool('report_back', { status: 'done', text: 'TAKEN' }));
        } else if (role === 'nudge') {
          events.push('nudge');
          text = secrets;
        } else if (scenario.startsWith('team ') && !events.includes('check')) {
          if (scenario === 'team deliver' && events.length && req.memberTool)
            replies.push(await tool('hand_over', { chat: 1, task: 'do not forward' }));
          if (agent === 'claude' && events.includes('worker') && (scenario !== 'team recovery' || dst.messages.at(-1)?.kind === 'report')) {
            events.push('check');
            final = await tool('report_back', { status: 'done', text: 'AFTER_CHECK' });
          } else if (scenario === 'team recovery' && agent === 'claude' && events.includes('worker')) {
            events.push('replacement');
          } else if (agent === 'claude') {
            if (scenario === 'team deliver') early = await tool('report_back', { status: 'done', text: 'TOO_EARLY' });
            const tasks = (scenario === 'team recovery' ? ['first'] : ['first','second']).map((id, i) => ({ id, title: id, task: id, agent: 'codex',
              domain: 'code', tier: 'standard', dependsOn: i ? ['first'] : [] }));
            text = ['Plan.', '```team-plan', JSON.stringify({ tasks }), '```'].join('\n');
          } else {
            events.push('worker');
            if (scenario === 'team recovery') {
              emit({ kind: 'tool', name: 'Edit', id: 'e', detail: 'a.ts' });
              return { ok: false, text: '', error: 'Individual quota reached. Resets in 2h.' };
            }
            if (scenario === 'team stop') {
              await Promise.race([wait, new Promise<void>(r => signal.addEventListener('abort', () => r(), { once: true }))]);
              return { ok: false, text: '', stopped: signal.aborted };
            }
          }
        } else if (relay && events.includes('last')) {
          events.push('relay');
          replies.push(await tool('hand_over', { chat: number, task: 'loop' }));
          text = '@claude another turn';
        } else if (ahead && events.includes('last')) {
          events.push('followup');
        } else if (role === 'judge' && (holdQuota || scenario === 'quota')) {
          events.push(role);
          replies.push(await tool('hand_over', holdQuota ? { take: true } : { task: 'AFTER_RESET' }));
        } else if (role === 'do' && holdQuota && (!events.length || scenario === 'quota unknown')) {
          events.push(role);
          const from = scenario === 'quota second' || scenario === 'quota orphan' ? 120 : 60;
          const to = scenario === 'quota first' || scenario === 'quota orphan late' ? 120 : 60;
          a.deps.limits = () => ({ claude: blocked(from), codex: blocked(from) });
          b.deps.limits = () => ({ codex: blocked(to) });
          return { ok: false, text: '', error: 'Individual quota reached.' + (scenario === 'quota unknown' ? '' : ' Resets in ' + to + 's.') };
        } else if (received.task.includes('report_back')) {
          events.push('do');
          replies.push(await tool('hand_over', { chat: 1, task: 'loop' }));
          if (scenario === 'missing model') return { ok: false, text: '', error: 'model not found' };
          if (scenario === 'tell failure' || scenario === 'disconnect' || scenario === 'last relay readonly')
            return { ok: false, text: '', error: 'session not found', sessionLost: true, sessionId: req.sessionId };
          if (['source observer','observer closed','owner closed','stop','unwatch','running loss','tab close','source close','stop there','follow up','no watch failure'].includes(scenario)) {
            await Promise.race([wait, new Promise<void>(r => signal.addEventListener('abort', () => r(), { once: true }))]);
            if (signal.aborted) return { ok: false, text: '', stopped: true };
            if (scenario === 'no watch failure') return { ok: false, error: 'after unwatch', text: '' };
          }
          if (['secret','silent','error'].includes(scenario)) {
            emit({ kind: 'tool', name: 'Write', id: 'sensitive', detail: 'PRIVATE_VALUE' });
            b.orch.questions.secrets.add('Q7');
            b.orch.questions.secrets.add('PRIVATE_VALUE');
            if (scenario === 'error') return { ok: false, error: secrets, text: '' };
            if (scenario === 'silent') text = secrets;
            else {
              replies.push(await tool('report_back', { status: 'done', text: 'Q7' }));
              replies.push(await tool('report_back', { status: 'done', text: 'ok', files: ['PRIVATE_VALUE'] }));
            }
          }
          if (scenario === 'edited files') {
            for (const detail of ['changed.ts','also.ts']) emit({ kind: 'tool', name: 'Edit', id: detail, detail });
          }
          if (scenario === 'correct again') {
            await tool('report_back', { status: 'done', text: 'DELIVERED', files: ['changed.ts'] });
            await tool('report_back', { status: 'blocked', text: 'CHECK_FAILED' });
          }
          if (scenario === 'correction') {
            replies.push(await tool('report_back', { status: 'done', text: 'PREMATURE' }));
            replies.push(await tool('report_back', { status: 'blocked', text: 'CHECK_FAILED' }));
            replies.push(await tool('report_back', { status: 'agree', text: 'INVALID' }));
          } else if (scenario === 'blocked') replies.push(await tool('report_back', { status: 'blocked', text: 'No access' }));
          else if (scenario !== 'silent') for (let i = 0; i < 2; i++)
            replies.push(await tool('report_back', { status: 'done', text: 'DELIVERED', files: ['changed.ts'] }));
          if (scenario === 'reported crash') return { ok: false, error: 'after tool', text: '' };
          if (scenario === 'result locked' || scenario === 'result orphan') {
            const change = desk.files.change.bind(desk.files);
            t.mock.method(desk.files, 'change', async (...args: Parameters<typeof change>) => {
              if (scenario === 'result orphan' ? !!b.job : started < 3) {
                started++;
                throw Object.assign(new Error('busy'), { code: 'EPERM' });
              }
              return change(...args);
            });
          }
        } else {
          events.push('last');
          if (relay) text = '@codex please check';
          if (ahead) {
            if (scenario !== 'last fallback') req.inbox!.write = async word => {
              steering.push(typeof word === 'string' ? word : word());
              return 'adopted';
            };
            await wait;
          }
          if (scenario === 'last stop') {
            emit({ kind: 'text', delta: '@codex please check' });
            await Promise.race([wait, new Promise<void>(r => signal.addEventListener('abort', () => r(), { once: true }))]);
            return { ok: false, text: '', stopped: signal.aborted };
          }
          replies.push(await tool('hand_over', { chat: number, task: 'loop' }));
        }
        emit({ kind: 'text', delta: text });
        return { ok: true, text, sessionId: 'standin-' + agent };
      },
    };

    if (paused) b.queue.push({ type: 'send', at: Date.now(), id: 'gate', text: 'WAIT', prefs });
    const runningFirst = scenario === 'busy 25s' || scenario === 'first running';
    const busy = runningFirst || scenario === 'result' || scenario === 'queued loss';
    const busyWork = runningFirst && store.use(dst, async () => {
      await b.run({ type: 'send', text: 'AHEAD', prefs, to: ['codex'] });
      await b.flush();
    });
    if (busyWork) await until(() => calls[0]?.task.includes('AHEAD') && b.orch.running, 'earlier CLI active');
    else if (busy) b.queue.push({ type: 'send', at: Date.now(), id: 'ahead', prefs, text: 'AHEAD' });
    if (scenario === 'disconnect' || scenario === 'missing model') dst.sessions.codex = { id: 'old', seen: 0 };
    const many = scenario === 'integrate' || scenario === 'fresh both';
    await store.use(src, async latest => {
      assert.equal(latest, src);
      await a.run({ type: 'send', text: quote, prefs: ['fresh readonly','readonly','numbered readonly','judge readonly','old readonly','no receipt readonly'].includes(scenario) ? { ...prefs, autonomy: 'readonly' } : prefs,
        to: many ? ['claude', 'codex'] : ['claude'], phone: scenario === 'phone' }, scenario === 'phone');
      if (scenario === 'busy source') {
        // Keep the source writer until the receiver is ready. No fresh job file event will release it.
        await until(() => desk['jobs'].some(j => j.state === 'ready') && !desk['scanning'] && !desk['pending'],
          'writer held through the last delivery notification');
        assert.deepEqual(events, ['do']);
      }
      await a.flush();
    });
    const cards = src.messages.flatMap(m => m.jobs ?? []);
    if (direct) {
      if (noSession || scenario === 'direct no memory') {
        assert.match(replies.at(-1)!.error, /session|紀錄/i);
        assert.equal(calls.length, 1);
        assert.equal(cards.at(-1)!.view.state, 'gaveup');
        assert.equal(await desk.files.read(cards.at(-1)!.id), undefined);
        if (nextAfterAnswer) {
          assert.ok((early as any).error);
          assert.equal((await desk.files.read(cards[0].id))?.state, 'draft');
        }
        return;
      }
      assert.ok(replies[Number(nextAfterAnswer)]?.sent, JSON.stringify(replies));
      const question = cards.at(-1)!;
      const id = question.id;
      assert.equal(question.kind, 'ask');
      if (scenario === 'direct duplicate') {
        assert.ok(replies[1].error && !replies[1].sent);
        assert.equal(cards.length, 1);
      }
      if (nextAfterAnswer) {
        assert.notEqual(cards[0].id, id);
        assert.ok((early as any).error);
        await until(() => events.includes('do'), 'the original session is answering');
        assert.deepEqual(events, ['do']);
        assert.equal((await desk.files.read(cards[0].id))?.state, 'draft');
        release();
      }
      if (scenario === 'direct mute') await desk.files.change(id, j => ({ ...j, since: Date.now() - 21000 }));
      if (['direct waiting','direct replaced','direct busy'].includes(scenario)) {
        await until(() => desk['jobs'].find(j => j.id === id && j.state === 'queued'), 'pending');
        assert.deepEqual(events, []);
        if (scenario === 'direct waiting') dst.messages.at(-1)!.questions = [];
        else {
          assert.ok(desk.view(dst.id).queue.some(row => row.job?.direct));
          b.queue.length = 0;
          if (scenario === 'direct replaced') dst.sessions.codex = { id: 'different', seen: 2 };
        }
        await store.use(dst, () => store.save(dst, false));
        desk.notify();
      }
      if (scenario === 'direct quota' || directOut || reminderQuota) {
        const held = await until(() => desk['jobs'].find(j => j.id === id && j.hold === 'quota'), 'wait for the same member');
        assert.ok(held.until && held.until > start);
        assert.equal(held.to.member, 'codex');
        assert.equal(held.count.runs, reminderQuota ? 1 : 0);
        tick = 65000;
        b.deps.limits = () => ({});
        desk.notify();
      }
      await until(() => events.includes('last') && !a.job && !b.job &&
        (scenario !== 'direct next' || events.includes('work')), 'answer delivered');
      const j = (await desk.files.read(id))!;
      const expected = scenario === 'direct team' ? 'claude' : 'codex';
      const missed = ['direct mute','direct old','direct replaced'].includes(scenario);
      const failed = missed || ['direct blocked','direct failed next','direct lost','direct error','direct silent twice'].includes(scenario);
      assert.equal(j.end, failed ? 'failed' : 'done');
      assert.ok(j.readonly && j.to.named && !j.to.team);
      assert.equal(j.to.member, expected);
      assert.equal(j.wake, 'go');
      assert.deepEqual(errors, []);
      assert.equal(j.count.judges, 0);
      assert.deepEqual(events, [...(missed ? [] : ['do']), ...reminderQuota ? ['nudge', 'nudge'] : scenario.startsWith('direct silent') ? ['nudge'] : [],
        ...directOut ? ['do'] : [], ...missed || ['direct lost','direct error','direct silent twice'].includes(scenario) ? [] : ['answered'],
        'last', ...scenario === 'direct next' ? ['work'] : []]);
      if (!missed) {
        assert.equal(calls[1].agent, expected);
        assert.match(calls[1].task, /WHY_INTEGER/);
        assert.equal((await other.readSaved(dst.id))?.messages.find(m => m.job)?.job?.kind, 'ask');
      }
      if (!failed) assert.match(calls.find((_, i) => i > 0 && calls[i].agent === 'claude' && calls[i].task.includes('INTEGER_REASON'))?.task ?? '', /INTEGER_REASON/);
      if (scenario === 'direct failed next') {
        assert.ok((final as any).error);
        assert.deepEqual(await desk.scheduled(src), []);
        assert.equal((await desk.files.read(cards[0].id))?.state, 'draft');
        assert.ok(desk.view(src.id).jobs[cards[0].id].actions.includes('send'));
      }
      assert.equal(b.prefs.autonomy, 'full');
      return;
    }
    if (later) {
      const count = (role: string) => receivedRoles.filter(v => v === role).length;
      const again = (text: string) => store.use(src, async () => {
        await a.run({ type: 'send', text: text + ' #' + number, prefs, to: ['claude'] });
        await a.flush();
      });
      assert.equal(cards.length, scenario === 'later wake' ? 2 : 1, JSON.stringify(replies));
      const id = cards.at(-1)!.id;
      const result = async () => (await desk.files.read(id))!;
      assert.equal(reminders[0], false);
      if (ordered) {
        const review = scenario.endsWith('review');
        if (scenario.endsWith('failure') || scenario.endsWith('unsaved') || scenario.endsWith('interrupted') || scenario.endsWith('deferred')) {
          const expected = scenario.endsWith('interrupted') ? 6 : 3;
          await until(() => count('do') || count('mine') === expected && !a.job, 'three local attempts');
          assert.equal(count('mine'), expected);
          const failed = await result();
          assert.equal(failed.end, 'failed');
          assert.ok(failed.later);
          assert.equal(count('do'), 0);
          return;
        }
        await until(() => count('mine') === (review ? 2 : 1), 'local work and its review');
        assert.equal((await result()).state, 'draft');
        await desk.action(src.id, id, 'send');
        await until(() => desk.view(src.id).jobs[id]?.state === 'draft', 'waiting on the local share');
        assert.deepEqual(desk.view(src.id).jobs[id].actions, ['decline']);
        assert.equal((await result()).state, 'draft', 'manual send cannot bypass a dependency');
        assert.equal(count('do'), 0);
        if (scenario.endsWith('stop') || scenario.endsWith('cancel')) {
          if (scenario.endsWith('stop')) await desk.stop(src.id, id, 'here');
          else await desk.action(src.id, id, 'decline');
          await until(() => !a.job, 'local CLI stopped');
          assert.equal((await result()).end, 'stopped');
          assert.equal(count('do'), 0);
          return;
        }
        release();
      } else if (scenario === 'later immediate') {
        assert.equal(replies[1]?.sent, true, JSON.stringify(replies));
      } else if (!['later relay','later timer','later wake'].includes(scenario)) {
        assert.equal(replies[0]?.accepted, true);
        await desk.files.change(id, x => ({ ...x, from: { ...x.from, window: 'before-reload' } }));
        await until(() => desk.view(src.id).jobs[id]?.state === 'draft', 'restored');
        assert.deepEqual(desk.label(a), { with: [] });
        assert.equal(desk.view(dst.id).jobs[id], undefined);
        t.mock.method(store.windows!, 'stop', async () => 'idle');
        if (scenario === 'later card') {
          const otherWork = store.use(dst, () => b.run({ type: 'send', text: 'RUNNING', to: ['codex'], prefs }));
          await until(() => calls.some(c => c.task.includes('RUNNING')), 'target running unrelated work');
          assert.equal(await desk.stopAcross(dst.id, Date.now()), 'stopped');
          await otherWork;
        }
        await desk.stopAcross(src.id, Date.now());
        assert.equal((await result()).state, 'draft');
        if (scenario === 'later queue') {
          await again('SECOND');
          await again('OTHER');
          await until(() => count('do') === 1 && !b.job, 'other first');
          assert.equal((await result()).state, 'draft');
          await again('BEGIN');
          assert.equal(src.messages.flatMap(m => m.jobs ?? [])[1].view.state, 'draft');
        } else if (scenario === 'later words') await again('CANCEL');
        else await desk.action(src.id, id, scenario === 'later cancel' ? 'decline' : 'send');
        if (scenario === 'later cancel' || scenario === 'later words') {
          await desk.action(src.id, id, 'send');
          assert.equal((await result()).end, 'declined');
          assert.equal(count('do'), 0);
          return;
        }
      }
      await until(() => count('last') === (scenario === 'later wake' ? 2 : 1) && !a.job, 'last after release');
      assert.equal((await result()).end, 'done');
      assert.equal(count('do'), ['later queue','later wake'].includes(scenario) ? 2 : 1);
      if (scenario === 'later queue') {
        assert.match(calls.filter((_, i) => receivedRoles[i] === 'do')[0].task, /OTHER/);
        await again('BEGIN');
        await until(() => count('do') === 3 && !b.job, 'second pending job');
      }
      if (scenario === 'later immediate') assert.match(calls[receivedRoles.indexOf('do')].task, /FIRST_SHARE/);
      if (scenario === 'later relay') assert.deepEqual(reminders, [false,true,true,false,false]);
      if (scenario === 'later wake') assert.deepEqual(reminders, [false,false,true,false,false]);
      if (ordered) {
        const job = await result();
        const prompt = p.jobSettled('#' + job.from.number + ' ' + job.from.name, 'OTHER_SIDE', 'OUR_SIDE', false, true);
        assert.ok(calls[receivedRoles.indexOf('do')].task.includes(prompt), 'a dependency must name the finished share');
      }
      if (scenario === 'later talk review') assert.deepEqual(receivedRoles, ['source','talk','weigh','mine','mine','mine','do','last']);
      if (attempts.length) assert.match(calls.filter((_, i) => receivedRoles[i] === 'do').at(-1)!.task, /UPDATED/);
      assert.deepEqual(errors, []);
      assert.ok(replies.every(x => !x.error), JSON.stringify(replies));
      return;
    }
    if (fresh) {
      const all = () => src.messages.flatMap(m => m.jobs ?? []);
      const runs = (role: string) => calls.filter((_, i) => receivedRoles[i] === role);
      if (scenario === 'fresh save' || scenario === 'fresh create' || scenario === 'fresh secret') {
        assert.match(openings[0]?.error ?? '', scenario === 'fresh secret' ? /confidential/ : /Nothing sent/, JSON.stringify(openings));
        assert.equal(runs('do').length, 0);
        await store.refresh();
        assert.equal(store.list().length, 2);
        assert.deepEqual(await desk.files.list(), []);
        return;
      }
      if (phased) await until(() => openings.length, 'first wake tried to start a new chat');
      assert.ok(openings[0]?.sent, JSON.stringify(openings));
      if (archived) {
        await until(() => runs('do').length === 2 && !desk['jobs'].some(j => j.id === cards[0].id), 'first batch archived');
        assert.ok(!(await desk.files.list()).some(j => j.id === cards[0].id));
        assert.equal((await desk.files.read(cards[0].id))?.end, 'done');
        release();
      }
      const card = all().at(-1)!;
      assert.equal(card.name, 'Login handoff');
      assert.equal(card.fresh, src.messages.find(m => m.role === 'user' && m.id !== 'user')!.id);
      await until(() => openings.length >= (scenario === 'fresh both' ? 3 : 2), 'fresh chat delivered and woke its source');
      await until(() => !desk['jobs'].some(j => j.id === card.id) && !a.orch.running, 'fresh batch closed');
      assert.equal(all().length, phased || scenario === 'fresh draft' ? 2 : 1);
      const closed = (await desk.files.read(card.id))!;
      assert.equal(closed.end, 'done');
      assert.deepEqual(closed.last?.jobs, [card.id]);
      if (scenario === 'fresh draft') assert.equal((await desk.files.read(cards[0].id))?.state, 'draft');
      assert.ok(openings.every(o => o.sent && o.chat === card.number), JSON.stringify(openings));
      assert.deepEqual(errors, []);
      assert.equal(runs('do').length, phased ? 2 : 1);
      const next = runs('do').at(-1)!;
      assert.equal(next.agent, 'codex');
      assert.ok(next.task.includes(quote) && next.task.includes('JOIN_BOTH'), next.task);
      assert.equal(next.access, scenario === 'fresh readonly' ? 'readonly' : 'full');
      assert.equal(runs('last').length, phased ? 2 : 1);
      if (phased) {
        assert.match(next.task, /SOURCE_A HANDOFF_B/);
        assert.match(runs('last')[0].task, /FIRST_RESULT/);
        assert.doesNotMatch(runs('last')[1].task, /FIRST_RESULT/);
      }
      assert.match(runs('last').at(-1)!.task, /NEW_RESULT/);
      await store.refresh();
      assert.equal(store.list().length, 3);
      const created = (await store.readSaved(store.numbers!.id(card.number)!))!;
      assert.equal(created.name, card.name);
      assert.equal(created.prefs?.roles?.owner, 'codex');
      assert.equal(created.prefs?.models?.codex, 'specific-model');
      assert.equal(created.prefs?.autonomy, next.access);
      assert.ok(!created.messages.some(m => m.id === 'user'));
      return;
    }
    if (group || draft || talk || paused) {
      assert.equal(cards.length, group ? 2 : 1, JSON.stringify(replies));
      const id = cards[0].id;
      const count = (role: string) => receivedRoles.filter(r => r === role).length;
      const task = (role: string) => calls[receivedRoles.indexOf(role)]?.task;
      const result = async () => (await desk.files.read(id))!;
      if (draft) {
        assert.equal(replies[0].accepted, true);
        assert.equal(replies[0].sent, undefined);
        assert.match(replies[0].note, /not sent/);
        if (['draft replace','draft revise','draft keep','draft failed'].includes(scenario)) {
          if (scenario === 'draft failed') t.mock.method(desk.files, 'create', async () => { throw new Error('disk full'); });
          await store.use(src, () => a.run({ type: 'send', text: 'APPROVE #' + (third ? store.numbers!.get(third.orch.conversation.id) : number), prefs, to: ['claude'] }));
          const fresh = src.messages.flatMap(m => m.jobs ?? [])[1];
          assert.ok(fresh);
          if (scenario === 'draft failed' || scenario === 'draft keep') {
            assert.equal((await result()).state, 'draft');
            assert.equal(fresh.view.state === 'notsaved', scenario === 'draft failed');
            if (third) await until(() => fresh.view.state === 'done', 'unrelated job finished');
            return;
          }
          assert.equal((await result()).end, 'declined');
          await desk.action(src.id, id, 'send');
          await until(() => cards[0].view.state === 'declined', 'stale card retired');
          assert.deepEqual(cards[0].view.actions, []);
          if (scenario === 'draft revise') {
            assert.equal((await desk.files.read(fresh.id))?.state, 'draft');
            assert.equal(count('do'), 0);
          } else {
            await until(() => fresh.view.state === 'done', 'new job finished');
            assert.equal(count('do'), 1);
            assert.match(task('do'), /UPDATED/);
          }
          return;
        }
        await desk.files.change(id, x => ({ ...x, from: { ...x.from, window: 'previous' } }));
        await until(() => desk.view(src.id).jobs[id]?.state === 'draft', 'draft restored');
        assert.equal(desk.view(dst.id).jobs[id], undefined);
        await store.use(src, () => a.run({ type: 'send', text: '繼續', prefs, to: ['claude'] }));
        await desk.action(dst.id, id, 'send');
        assert.deepEqual(errors, []);
        assert.equal(src.messages.flatMap(m => m.jobs ?? []).length, 1);
        if (scenario === 'draft close') await desk.close(src.id);
        assert.equal((await result()).state, 'draft');
        assert.equal(count('do'), 0);
        const op = scenario === 'draft send' ? 'send' : 'decline';
        await Promise.all([desk.action(src.id, id, op), desk.action(src.id, id, op)]);
        if (op === 'decline') {
          await desk.action(src.id, id, 'send');
          assert.equal((await result()).end, 'declined');
          assert.equal(count('do'), 0);
          return;
        }
      }
      if (paused) {
        await until(() => desk.view(src.id).jobs[id]?.state === 'behind', 'queue before restart');
        const last = scenario === 'paused last', own = scenario === 'paused own';
        const done = scenario === 'paused ready' || last || own;
        const half = scenario === 'paused half';
        await desk.files.change(id, x => ({ ...x, host: 'previous', from: { ...x.from, window: 'previous' },
          state: own ? 'returned' : done ? 'ready' : half ? 'running' : 'queued', hold: undefined,
          kind: own ? 'settle' : 'work', settled: own ? 'agreed' : undefined,
          last: last ? { jobs: [id], state: 'running', runs: 1 } : undefined,
          own: own ? { state: 'running', task: 'OWN_ONLY', runs: 1 } : undefined,
          count: { ...x.count, runs: done || half ? 1 : 0 },
          report: done ? { status: 'done', text: 'SAVED_OK', files: [], at: Date.now() } : undefined,
          turns: own || last ? { from: { role: own ? 'mine' : 'last', who: 'claude', window: 'previous', at: 1, message: 'former' } } :
            half ? { to: { role: 'do', who: 'codex', window: 'previous', at: 1, message: 'former' } } : {} }));
        await until(() => desk.view(src.id).jobs[id]?.state === 'paused', 'pause only');
        b.queue.length = 0;
        await desk['scan']();
        assert.equal(count('do') + count('last'), 0);
        if (scenario === 'paused stop') {
          await desk.action(src.id, id, 'stop');
          assert.equal((await result()).end, 'stopped');
          assert.equal(count('do') + count('last'), 0);
          return;
        }
        const target = scenario === 'paused other' ? b : a;
        if (scenario === 'paused short') {
          for (const phrase of ['繼續吧！','好，繼續','接著做','請繼續做啊。','好的，再試一次囉','嗯，接着做吧','OK, continue please!', 'хорошо, продолжай!'])
            assert.ok(desk.paused(a, phrase), phrase);
          for (const phrase of ['不要繼續','繼續吧，改別的','continue with the other job','接著做這件','продолжай работу'])
            assert.equal(desk.paused(a, phrase), undefined, phrase);
        }
        if (scenario === 'paused many') {
          b.queue.push({ type: 'send', at: Date.now(), id: 'another', text: 'WAIT', prefs });
          await store.use(src, () => a.run({ type: 'send', text: quote + ' AGAIN', prefs, to: ['claude'] }));
          const otherId = src.messages.flatMap(m => m.jobs ?? [])[1].id;
          await until(() => desk.view(src.id).jobs[otherId]?.state === 'behind', 'another request');
          await desk.files.change(otherId, x => ({ ...x, hold: 'restart' }));
          await until(() => desk.view(src.id).jobs[otherId]?.state === 'paused', 'both paused');
          b.queue.length = 0;
          await store.use(src, () => a.run({ type: 'send', text: '繼續', prefs }));
          assert.ok((await desk.files.read(otherId))?.hold !== 'restart');
          await until(() => count('last') === 2 && !a.job && !b.job, 'both jobs resumed');
          assert.equal(count('do'), 2);
          return;
        }
        await store.use(target.orch.conversation, () => target.run({ type: 'send', text: scenario === 'paused short' ? '繼續吧' : '繼續', prefs }));
      }
      if (scenario === 'talk close source') {
        await until(() => count('mine') && count('do'), 'both shares active');
        await desk.close(src.id);
        assert.equal((await result()).stop, undefined);
        await until(() => !a.job, 'sender stopped its share');
        assert.ok(b.job);
        release();
        await until(() => desk['jobs'].every(x => x.end) && !b.job, 'recipient finished');
        const closed = await result();
        assert.equal(closed.own?.state, 'failed');
        assert.equal(closed.report?.text, 'TWO_OK');
        assert.equal(closed.wake, 'none');
        assert.equal(count('last'), 0);
        return;
      }
      if (scenario === 'talk stop') {
        await until(() => count('mine') && count('do'), 'both shares active');
        await desk.action(src.id, id, 'stop');
        await until(() => cards[0].view.state === 'stopped', 'both shares stopped');
        assert.equal(count('last'), 0);
        assert.equal((await result()).end, 'stopped');
        return;
      }
      if (removes) {
        // Settled and still queued: the row's Remove ends it, also while the sender is at its own share.
        const own = scenario === 'talk remove';
        await until(() => desk.view(dst.id).queue[0]?.text.includes('OURS') && count('mine') === Number(own), 'settled and queued');
        const unheard = own ? t.mock.method(desk as any, 'acknowledge', async () => {}) : undefined;
        await desk.action(dst.id, id, 'withdraw');
        if (unheard) {
          await until(() => desk['jobs'].some(x => x.id === id && x.stop?.tries), 'the stop is repeated until it is heard');
          unheard.mock.restore();
        }
        await until(() => cards[0].view.state === 'stoppedthere' && !a.job, 'removed for good');
        const job = await result();
        assert.deepEqual([job.end, job.stop?.by, job.turns], ['stopped', 'there', {}]);
        assert.deepEqual(b.queue.map(x => x.text), ['WAIT'], 'his own message keeps its place');
        b.queue.length = 0;
        desk.notify();
        await desk['scan']();
        await new Promise(r => setTimeout(r, 200));
        assert.deepEqual([count('do'), count('mine'), count('last')], [0, Number(own), 0]);
        return;
      }
      if (scenario === 'group unwatch') {
        await until(() => count('do') === 2, 'both jobs received');
        await desk.action(src.id, cards[1].id, 'unwatch');
        await until(() => count('last') > 0, 'no wait for ignored sibling');
        release();
      }
      await until(() => cards.every(card => ['bothdone','done','tookdone','halfdone','gaveup','unwatched'].includes(card.view.state)),
        'final cards ' + scenario);
      if (group) await until(() => desk['jobs'].every(x => x.end) && !a.job && !b.job && !third!.job, 'both closed');
      await desk['scan']();
      desk.notify();
      const j = await result();
      assert.deepEqual(errors, []);
      assert.ok(replies.every(x => !x.error), JSON.stringify(replies));
      assert.equal(count('last'), 1, JSON.stringify(receivedRoles));
      if (group) {
        const other = (await desk.files.read(cards[1].id))!;
        assert.equal(other.end, 'done');
        assert.ok(j.last && !other.last);
        assert.deepEqual(j.last.jobs, cards.map(c => c.id));
        assert.equal(count('do'), scenario === 'group mixed' ? 3 : scenario === 'group exhausted' ? 4 : 2);
        assert.equal(count('judge'), scenario === 'group exhausted' ? 2 : ['group mixed','group take'].includes(scenario) ? 1 : 0);
        assert.equal(task('last').split(quote).length - 1, 1);
        if (scenario !== 'group unwatch') assert.match(task('last'), /THREE_OK/);
        if (scenario === 'group missing' || scenario === 'group exhausted') assert.ok(task('last').includes(p.jobMissing));
        else assert.ok(task('last').includes(scenario === 'group take' ? 'TAKEN_OK' : 'TWO_OK'));
        if (scenario === 'group mixed') {
          assert.equal(count('judge'), 1);
          assert.equal(count('answer'), 1);
          assert.match(steering.join(''), /ANSWER_THREE/);
        }
        if (scenario === 'group take') assert.ok(task('take').includes(p.jobTake('#' + number, '2／3', p.userTag, true)));
      } else if (talk) {
        assert.deepEqual(markRuns, repeat ? [1, 2] : [1]);
        assert.equal(count('nudge'), remind ? markRuns.length : 0);
        assert.equal(j.count.replies, markRuns.length);
        if (noReply) {
          assert.match(task('weigh'), /PLAIN_SECOND/);
          assert.ok(!task('weigh').includes('theirs:'));
          assert.equal(j.fails.length, 0);
        }
        assert.equal(count('talk'), count('weigh'));
        for (const [i, r] of receivedRoles.entries()) {
          if (r === 'talk' || r === 'nudge' || r === 'weigh') assert.equal(calls[i].access, 'readonly');
          if (r === 'mine' || r === 'do') assert.equal(calls[i].access, 'full');
        }
        assert.equal(j.settled, agrees ? 'agreed' : scenario === 'talk theirs' ? 'theirs' : 'ours');
        assert.equal(j.count.runs, ['talk peer retry','talk take'].includes(scenario) ? 2 : 1);
        assert.equal(j.own?.runs, scenario === 'talk half' ? 3 : scenario === 'talk retry' ? 2 : 1);
        if (scenario === 'talk defaults') assert.ok(!j.once);
        if (scenario === 'talk take') {
          assert.equal(cards[0].view.state, 'tookdone');
          assert.equal(cards[0].view.text, 'TAKEN_OK');
          assert.ok(task('last').includes(p.jobDone('#' + j.from.number + ' ' + j.from.name,
            p.jobBy('Claude', new Date(j.report!.at).toTimeString().slice(0, 5)))));
        } else assert.equal(cards[0].view.state, scenario === 'talk half' || scenario === 'talk once' ? 'halfdone' : 'bothdone');
        assert.equal(cards[0].task, j.finalTask);
        // The recipient also hears what the sender edits, as the files to leave alone.
        assert.ok(task('do').includes(p.jobSettled('#' + j.from.number + ' ' + j.from.name, j.finalTask!, j.own!.task)));
        assert.ok(task('mine').includes(p.jobMine(j.own!.task, '#' + number)));
        if (scenario === 'talk overlap') assert.deepEqual([j.finalTask, j.own!.task], [preview, mine]);
        else {
          assert.match(j.finalTask!, /other\.ts/);
          assert.equal(j.own!.task, 'Edit PLAN.md');
        }
        if (scenario === 'talk peer retry') assert.equal(j.task, 'RETRY_FIRST');
        if (!noReply) assert.match(task('last'), /COUNTER because/);
        assert.equal(dst.messages.filter(m => m.job?.what === 'final').length, 1);
      } else {
        const alreadyDone = ['paused ready','paused last','paused own'].includes(scenario);
        assert.equal(count('do'), alreadyDone ? 0 : 1);
        if (scenario === 'paused last') {
          assert.equal(j.last?.runs, 2);
          assert.ok(task('last').startsWith(p.jobResume('2／3')));
        }
        if (scenario === 'paused own') {
          assert.equal(j.own?.runs, 2);
          assert.equal(count('mine'), 1);
          assert.ok(task('mine').startsWith(p.jobResume('2／3')));
          assert.match(task('last'), /MINE_OK/);
        }
        assert.equal(j.count.runs, scenario === 'paused half' ? 2 : 1);
        if (alreadyDone) assert.match(task('last'), /SAVED_OK/);
        if (scenario === 'paused half') assert.ok(task('do').includes(p.jobRetry('x', 'y', '2／3', 'z').split('\n').at(-1)!));
      }
      return;
    }
    if (scenario.startsWith('pass ')) {
      assert.deepEqual(events.slice(0, 2), ['claude','codex']);
      if (scenario === 'pass ordinary' || scenario === 'pass twice') {
        assert.equal(events.length, scenario === 'pass twice' ? 3 : 2);
        assert.ok(replies[0]?.error);
        assert.equal(cards.length, 0);
        assert.equal((await desk.files.list()).length, 0);
        return;
      }
    }
    if (['phone','no source','absent','excluded','source secret','clock','background'].includes(scenario)) {
      assert.equal(calls.length, 1);
      if (scenario === 'phone') assert.ok(!calls[0].tools.includes('hand_over'));
      else if (scenario === 'source secret') assert.match(replies[0].error, /confidential/);
      else assert.ok(replies[0].error, JSON.stringify(replies));
      assert.equal(cards.length, ['no source','absent'].includes(scenario) ? 1 : 0);
      assert.equal((await desk.files.list()).length, 0);
      return;
    }
    assert.equal(cards.length, 1, JSON.stringify({ replies, warnings, events, calls }));
    const id = cards[0].id;
    assert.equal(replies.filter(r => r.sent).length, many || scenario === 'team deliver' ? 2 : 1);
    if (scenario.startsWith('join ')) {
      const direct = (text: string) => b.run({ type: 'send', text, to: ['codex'], prefs });
      if (scenario === 'join retry') {
        await until(() => events.filter(x => x === 'do').length === 2, 'retry active');
        await direct('再試一次');
        assert.equal(b.queue.length, 0);
      } else if (['join running','join same','join other'].includes(scenario)) {
        await until(() => events.includes('do'), 'receiver active');
        await direct(scenario === 'join running' ? '繼續' : 'ADDENDUM');
        assert.equal(b.queue.length, scenario === 'join running' ? 0 : 1);
      } else if (scenario === 'join before' || scenario === 'join idle') {
        await until(() => events.includes('judge'), 'retry not yet decided');
        await other.use(dst, () => direct(scenario === 'join idle' ? '現在幾點？' : '再試一次'));
      } else {
        await until(() => events.includes('take') && receiver['jobs'].some(x => x.state === 'taking'), 'take in progress');
        const manual = other.use(b.orch.conversation, async current => {
          if (current !== b.orch.conversation) b.orch.load(current);
          await direct(scenario === 'join taking' ? 'continue' : 'SWITCH_NOW');
          await b.flush();
        });
        if (scenario === 'join stop') {
          await until(() => events.includes('his'), 'swap requested');
          await desk.action(src.id, id, 'stop');
        }
        await manual;
        if (scenario === 'join forward') await until(() => steering.length > 0, 'forwarded note');
      }
      release();
    }
    if (scenario.startsWith('parts ')) {
      await until(() => events.includes('do'), 'wait for new instructions');
      const text = 'FIRST_PART' + 'x'.repeat(12000) + 'SECOND_PART 先別合併' + 'y'.repeat(12000) + 'LAST_PART';
      await store.use(src, async latest => {
        const c = a.orch.conversation;
        assert.equal(latest, c);
        c.messages.push({ id: 'later', role: 'user', createdAt: Date.now(), status: 'done', steered: ['codex'],
          parts: [{ type: 'text', text }] });
        await store.save(c, false);
      });
      release();
    }
    if (scenario === 'ask close source') {
      await until(() => events.includes('answer'), 'answering from source');
      await desk.close(src.id);
      assert.equal((await desk.files.read(id))!.stop, undefined);
      await until(() => !a.job && !b.job && steering.length > 0, 'fallback delivered');
      assert.ok(steering[0].includes((await import('../core/prompts')).prompts().jobNoAnswer('#' + store.numbers!.get(src.id))));
      assert.deepEqual(events, ['do','answer']);
      assert.equal((await desk.files.read(id))!.report?.text, 'DELIVERED');
      return;
    }
    if (scenario === 'ask stop' || scenario === 'ask human') {
      await until(() => events.includes('answer'), 'sender starts read-only answer');
      if (scenario === 'ask stop') await desk.action(src.id, id, 'stop');
      else {
        const q = await until(() => a.orch.conversation.messages.flatMap(m => m.questions ?? [])
          .find(q => q.status === 'waiting' && !q.member), 'the human question belongs to the sender');
        assert.equal(b.orch.conversation.messages.some(m => m.questions?.some(q => !q.member)), false);
        await until(() => desk.view(src.id).jobs[id]?.state === 'asking', 'sender is asking the user');
        a.orch.questions.answer(q.id, { answers: { decision: { options: [], text: 'USER_DECISION' } } });
      }
      release();
    }
    if (restore) {
      await until(() => events.includes('do'), 'live receiver');
      desk.dispose();
      await store.windows!.dispose();
      const next = new ConversationStore(context, undefined, undefined, join(dir, 'shared'));
      await next.ready;
      const restored: typeof sessions = [];
      const standby: typeof desk = new JobDesk(next, () => restored, no, no, () => true, {
        background: chat => {
          const live = new ChatSession('background', prefs, { ...deps, desk: standby }, next, no, no, no);
          live.orch.load(chat);
          restored.push(live);
          sessions.push(live);
          return live;
        },
      });
      t.after(async () => { standby.dispose(); await next.dispose(); });
      await next.windows!.update([], [src.id]);
      release();
      standby.notify();
      await until(() => restored.some(s => s.orch.conversation.messages.some(m => m.jobs?.[0]?.view.state === 'done')), 'sender in background', 4000);
      assert.equal(restored.length, 1);
      assert.deepEqual(events, scenario === 'restore judge' ? ['do','judge','do','last'] : ['do','last']);
      return;
    }
    if (scenario === 'source observer') {
      await until(() => events.includes('do'), 'receiver started');
      await receiver.close(src.id);
      assert.equal((await desk.files.read(id))!.wake, 'go');
      release();
    }
    if (scenario === 'observer closed' || scenario === 'owner closed') {
      await until(() => events.includes('do'), 'active owner');
      await desk.close(dst.id);
      assert.equal((await desk.files.read(id))!.stop, undefined);
      if (scenario === 'owner closed') await receiver.close(dst.id);
      release();
    }
    if (scenario.startsWith('turn ')) {
      const active = await until(() => dst.messages.find(m => m.background?.length), 'background command');
      assert.deepEqual(await b.orch.stopTurn(scenario === 'turn drop' ? [active.id] : undefined), { ok: true });
      assert.equal(active.background![0].status, 'running');
      release();
    }
    if (scenario === 'result orphan') {
      await until(() => started && !b.job, 'failed result writes');
      desk.notify();
    }
    if (holdQuota || scenario === 'quota') {
      const waiting = async (probes: number) => until(() => desk['jobs'].find(j => j.id === id &&
        j.hold === 'quota' && j.count.probes === probes), 'waiting without a CLI');
      const job = await waiting(0);
      const view = desk.view(src.id).jobs[id];
      if (scenario === 'quota unknown') {
        assert.equal(view.until, undefined);
        assert.ok(lookups > 0);
      } else assert.equal(view.until, start + 60000);
      assert.equal(view.both, holdQuota ? true : undefined);
      assert.equal(job.count.runs, 0, 'quota rejection before any work does not use an attempt');
      assert.equal(view.fails?.[0].idle, true);
      assert.equal(view.who, 'codex');
      assert.deepEqual(events, [holdQuota ? 'do' : 'judge']);
      if (scenario === 'quota stop') await desk.action(src.id, id, 'stop');
      if (scenario === 'quota across') assert.equal(await desk.stopAcross(dst.id, Date.now()), 'stopped');
      const orphan = scenario === 'quota orphan' || scenario === 'quota orphan late';
      if (orphan) {
        desk.dispose();
        await store.windows!.dispose();
      }
      const intervals = scenario === 'quota unknown' ? [3600,7200,14400] : scenario === 'quota orphan late' ? [60,60] : [60];
      for (const [probe, seconds] of intervals.entries()) {
        const prev = events.length;
        tick += (seconds - 5) * 1000;
        desk.notify();
        receiver.notify();
        await new Promise(r => setTimeout(r, 120));
        assert.equal(events.length, prev);
        tick += 6000;
        for (let i = 0; i < 3; i++) { desk.notify(); receiver.notify(); }
        if (scenario === 'quota orphan late' && probe === 0) {
          await new Promise(r => setTimeout(r, 120));
          assert.deepEqual(events, ['do'], 'do not launch #1 in a dead window or #2 before its deadline');
        }
        if (scenario === 'quota unknown' && probe < 2) {
          assert.equal((await waiting(probe + 1)).alarm?.both, true);
          assert.equal(events.length, prev + 1);
        }
      }
      if (orphan) {
        await until(() => events.length === 2, 'surviving receiver');
        assert.deepEqual(events, ['do','do']);
        return;
      }
      await until(() => desk['jobs'].find(j => j.id === id)?.end || !desk['jobs'].some(j => j.id === id), 'quota outcome');
      const outcome = (await desk.files.read(id))!;
      assert.equal(outcome.end, scenario === 'quota stop' || scenario === 'quota across' ? 'stopped' : scenario === 'quota unknown' ? 'failed' : 'done');
      if (scenario === 'quota unknown') assert.equal(outcome.count.probes, 3);
      const expected = scenario === 'quota unknown' ? ['do','do','do','do'] :
        scenario === 'quota stop' || scenario === 'quota across' ? ['do'] : scenario === 'quota' ? ['judge','do','last'] :
        scenario === 'quota first' ? ['do','judge','take'] : ['do','do'];
      assert.deepEqual(events, expected);
      assert.equal(calls.length, expected.length + 1);
      return;
    }
    if (scenario === 'withdraw') {
      assert.equal((await desk.files.read(id))?.hold, 'queue');
      const pending = desk.view(dst.id).queue[0];
      assert.equal(pending.job?.id, id);
      await desk.action(dst.id, id, 'withdraw');
      assert.equal((await desk.files.read(id))?.end, 'withdrawn');
      assert.equal(calls.length, 1);
      assert.equal(b.queue[0].text, 'AHEAD');
      return;
    }
    if (scenario === 'team stop' || scenario === 'last stop') {
      const team = scenario === 'team stop';
      await until(() => events.includes(team ? 'worker' : 'last'), 'working on job');
      if (team) await desk.action(src.id, id, 'stop');
      else await desk.stop(src.id, id, 'here');
      await until(() => !a.job && !b.job, 'team or integration stopped');
      const final = (await desk.files.read(id))!;
      assert.equal(final.end, team ? 'stopped' : 'done');
      if (team) {
        assert.equal(final.to.team, true);
        assert.equal(final.to.member, 'claude');
        assert.deepEqual(dst.messages.find(m => m.plan)?.plan?.map(t => t.status), ['stopped','stopped']);
        assert.deepEqual(events, ['worker']);
      } else {
        assert.equal(final.last?.state, 'failed');
        assert.deepEqual(events, ['do','last']);
      }
      assert.equal(calls.length, 3);
      return;
    }
    if (ahead) {
      await until(() => events.includes('last'), 'integration started');
      try {
        const priority = scenario === 'last priority';
        await a.run({ type: 'send', text: 'HOLD_MERGE', prefs, to: ['claude'], priority });
        if (!priority) {
          assert.equal(a.queue.length, 1);
          await a.run({ type: 'sendQueued', id: a.queue[0].id });
        }
        assert.equal(a.queue.length, 0);
        if (scenario !== 'last fallback') await until(() => steering.length, 'received in the running turn');
      } finally { release(); }
    }
    if (scenario.startsWith('no receipt')) {
      assert.equal((await desk.files.read(id))?.state, 'sent');
      await desk.files.change(id, j => ({ ...j, since: Date.now() - 21000 }));
    }
    if (scenario === 'running loss' || scenario === 'queued loss') {
      if (scenario === 'running loss') await until(() => events.length, 'CLI received work');
      else {
        assert.equal((await desk.files.read(id))?.state, 'queued');
        await desk.files.change(id, x => ({ ...x, since: Date.now() - 21000 }));
      }
      receiver.dispose();
      b.orch.stop();
      release();
      await until(() => !b.job && !other.shared!.owns(dst.id), 'released remote writer');
      if (scenario === 'running loss') {
        // The extension host may disappear before its CLI. Keep a real child in the writer marker.
        const { spawn } = await import('node:child_process');
        const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { windowsHide: true });
        const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
        try {
          assert.ok(child.pid);
          writeFileSync(join(store.shared!.dir, dst.id + '.active'), JSON.stringify([child.pid]));
          await other.dispose();
          assert.ok(await store.shared!.writing(dst.id));
          await desk['advance']((await desk.files.read(id))!);
          assert.equal((await desk.files.read(id))?.state, 'running');
          assert.deepEqual(events, ['do']);
        } finally {
          child.stdin.end();
          await exited;
        }
        assert.ok(!await store.shared!.writing(dst.id));
      } else {
        await other.dispose();
        desk.notify();
        await until(() => desk['jobs'].some(j => j.id === id && j.lostAt), 'remote window declared gone');
        const next = session();
        next.orch.load(dst);
        sessions.push(next);
        await store.windows!.update([src.id, dst.id]);
        await desk.files.change(id, x => ({ ...x, lostAt: Date.now() - 21000 }));
      }
    } else if (busy) {
      assert.equal((await desk.files.read(id))?.hold, busyWork ? 'busy' : 'queue');
      if (scenario === 'busy 25s') await new Promise(r => setTimeout(r, 25000));
      assert.equal((await desk.files.read(id))?.state, 'queued');
      if (busyWork) {
        release();
        await busyWork;
        assert.match(calls.shift()!.task, /AHEAD/);
      } else b.queue.shift();
      if (!busyWork) dst.messages.push({ id: 'next', role: 'user', status: 'done', createdAt: 4, parts: [{ type: 'text', text: 'UNRELATED' }] });
    }
    const stopping = ['stop','stop there','tab close','follow up'].includes(scenario);
    if (stopping || scenario === 'unwatch' || scenario === 'source close' || scenario === 'no watch failure') {
      await until(() => events.length, 'receiver');
      if (scenario === 'tab close' || scenario === 'source close') {
        const tab = scenario === 'source close' ? a : b;
        const done = desk.close(tab.orch.conversation.id);
        tab.close();
        await done;
      } else if (scenario === 'stop there') await desk.stop(dst.id, id, 'there');
      else {
        if (scenario === 'follow up') {
          await b.run({ type: 'send', text: 'FOLLOW_UP', prefs, to: ['codex'] });
          await b.run({ type: 'sendQueued', id: b.queue[0].id });
          assert.equal(b.queue[0]?.text, 'FOLLOW_UP');
          assert.equal(calls.length, 2);
        }
        await desk.action(src.id, id, stopping ? 'stop' : 'unwatch');
      }
      release();
    }
    if (scenario === 'busy source') await until(() => events.includes('last'), 'source writer released', 2500);
    else for (let i = 0; i < 5; i++) desk.notify();
    // The watcher sees closed before applying the final snapshot. The initial old-window card also says "old".
    if (scenario.startsWith('old')) await until(() => events.length && cards[0].view.state ===
      (scenario === 'old readonly' ? 'old' : 'tookdone'), 'old window fallback snapshot');
    await until(() => cards[0].view.at && ['done','tookdone','gaveup','stopped','stoppedthere','unwatched','mute','old','bothdone'].includes(cards[0].view.state) &&
      !a.job && !b.job && !desk['jobs'].some(j => j.id === id && j.state !== 'closed'), 'final card: ' + scenario);
    const j = (await desk.files.read(id))!;
    if (scenario.startsWith('pass ')) {
      assert.equal(j.quote, quote);
      assert.equal(j.end, 'done');
      assert.equal(j.count.runs, 1);
      assert.equal(j.from.member, 'codex');
      return;
    }
    if (scenario.startsWith('join ')) {
      const user = b.orch.conversation.messages.filter(m => m.role === 'user' && !m.job).slice(1);
      assert.equal(user.length, 1, JSON.stringify(events));
      assert.equal(b.queue.length, 0);
      if (scenario === 'join idle') {
        // The first run failed and the sender took over. The unrelated question spent no attempt.
        assert.equal(events.filter(r => r === 'take').length, 1);
        assert.equal(j.count.runs, 2, JSON.stringify(events));
        assert.equal(j.fails.at(-1)?.why, 'his');
        assert.equal(j.fails.at(-1)?.idle, true);
        assert.equal(cards[0].view.fails?.filter(f => !f.idle).length, 1);
        return;
      }
      assert.equal(j.end, scenario === 'join stop' ? 'stopped' : 'done', JSON.stringify(events));
      assert.equal(j.count.runs, events.includes('take') || scenario === 'join retry' ? 2 : 1);
      if (scenario === 'join swap') {
        assert.deepEqual(events, ['do','judge','take','his','exited','editing','last']);
        assert.equal(j.report?.text, 'HIS_RESULT');
        assert.equal((final as any).yours, true);
        assert.equal(j.stop, undefined);
      } else if (scenario === 'join stop') {
        assert.ok(!events.includes('editing') && !events.includes('last'));
      } else if (scenario === 'join before') {
        assert.deepEqual(events, ['do','judge','his','last']);
        assert.ok((final as any).error);
        assert.equal(j.report?.text, 'HIS_RESULT');
      } else if (scenario === 'join missed') {
        assert.match((final as any).error, /not confirmed/);
        assert.equal(steering.length, 0);
        assert.equal(j.report?.text, 'TAKEN');
      } else if (scenario === 'join forward') {
        assert.match(steering.join(''), /SWITCH_NOW/);
        assert.deepEqual(final, { accepted: true });
        assert.equal(j.report?.text, 'TAKEN');
      } else if (scenario === 'join other') {
        assert.equal(events.filter(x => x === 'ordinary').length, 1);
        const task = calls.find(x => x.task.includes('ADDENDUM'))!.task;
        assert.match(task, /TASK-claude/);
        assert.ok(task.includes((await import('../core/prompts')).prompts().jobEnded.done), task);
      } else {
        if (scenario === 'join same') {
          assert.ok((final as any).accepted);
          assert.match(steering.join(''), /ADDENDUM/);
        }
        assert.equal(user[0].joined?.number, j.from.number);
        assert.equal(user[0].joined?.who, scenario === 'join taking' ? 'claude' : undefined);
        assert.ok(!events.includes('ordinary'));
      }
      return;
    }
    if (scenario.startsWith('parts ')) {
      const reads = calls.slice(2);
      assert.doesNotMatch(JSON.stringify([j, dst]), /FIRST_PART|SECOND_PART|LAST_PART/);
      assert.deepEqual(readdirSync(project, { recursive: true }), []);
      if (scenario === 'parts rotate') {
        assert.equal(j.end, 'failed');
        assert.deepEqual(events, ['do','read','read','read','read']);
        assert.ok(reads.every(x => x.access === 'readonly'));
        assert.match(reads[2].task, /FIRST_PART/);
        return;
      }
      assert.equal(j.end, scenario === 'parts fail' ? 'failed' : 'done', events.join());
      if (scenario === 'parts fail') {
        assert.deepEqual(events, ['do','read','read','read']);
        assert.ok(reads.every(x => x.access === 'readonly'));
        assert.match(reads[2].task, /SECOND_PART/);
        return;
      }
      if (scenario === 'parts forget') {
        assert.equal(reads.length, 1);
        assert.match(reads[0].task, /FIRST_PART.*SECOND_PART.*LAST_PART/);
        return;
      }
      const again = scenario === 'parts switch' || scenario === 'parts session';
      assert.deepEqual(events, ['do','read','read',...(scenario === 'parts ok' ? ['last'] :
        ['judge',...(again ? ['read','read'] : []),'take'])]);
      for (const start of again ? [0,3] : [0]) {
        assert.match(reads[start].task, /Codex|GPT/i);
        assert.match(reads[start].task, /FIRST_PART/);
        assert.match(reads[start + 1].task, /SECOND_PART 先別合併/);
        assert.match(reads[start + 2].task, /LAST_PART/);
        assert.deepEqual(reads.slice(start, start + 2).map(x => x.access), ['readonly','readonly']);
      }
      assert.equal(reads.at(-1)?.agent, scenario === 'parts switch' ? 'codex' : 'claude');
      assert.equal(reads.at(-1)?.access, 'full');
      return;
    }
    if (scenario.startsWith('ask ')) {
      assert.ok((early as any)?.accepted);
      assert.equal(j.end, scenario === 'ask stop' ? 'stopped' : 'done', events.join());
      assert.equal(j.count.runs, 1);
      assert.equal(calls[2].access, 'readonly');
      assert.match(calls[2].task, /ASK_FIRST/);
      assert.equal(j.count.questions, scenario === 'ask limit' ? 2 : 1);
      if (scenario === 'ask stop') assert.deepEqual(events, ['do','answer']);
      else if (scenario === 'ask live' || scenario === 'ask limit') {
        assert.equal(steering.length, j.count.questions);
        assert.ok(steering.every(x => x.includes('ANSWER_ONLY')));
        assert.ok(!events.includes('on'));
        if (scenario === 'ask limit') assert.ok((final as any).error);
      } else {
        assert.deepEqual(events, ['do','answer',...(scenario === 'ask lost' ? ['answer'] : []),'on','last']);
        assert.match(calls.at(-2)!.task, scenario === 'ask lost' ? /blocked/ : scenario === 'ask human' ? /USER_DECISION/ : /ANSWER_ONLY/);
        assert.equal(b.orch.conversation.messages.filter(m => m.job?.what === 'answer').length, 1);
      }
      return;
    }
    if (scenario.startsWith('turn ')) {
      assert.equal(dst.messages.find(m => m.background?.length)?.background?.[0].status, 'completed');
      assert.equal(j.stop?.by, 'there');
      assert.equal(j.end, 'stopped');
      assert.deepEqual(events, ['do']);
      return;
    }
    if (scenario === 'owner closed') {
      assert.equal(j.stop?.by, 'tab');
      assert.equal(j.end, 'stopped');
      return;
    }
    if (scenario === 'team recovery' || scenario === 'relay delivered' || scenario === 'result locked' || scenario === 'result orphan' || scenario === 'observer closed') {
      assert.equal(j.end, 'done');
      assert.equal(j.count.runs, 1);
      assert.equal(j.count.judges, 0);
      assert.deepEqual(j.fails, []);
      if (scenario === 'team recovery') assert.deepEqual(events, ['worker','replacement','check','last']);
      if (scenario === 'relay delivered') assert.deepEqual(calls.map(c => c.agent), ['claude','codex','claude','claude']);
      if (scenario === 'result locked') assert.equal(started, 3);
      return;
    }
    if (scenario === 'relay failure') {
      assert.equal(j.end, 'failed');
      assert.equal(j.fails[0].who, 'claude');
      assert.equal(j.count.runs, 1);
      return;
    }
    if (scenario === 'no quota start' || scenario === 'empty once') {
      assert.deepEqual(events, scenario === 'empty once' ? ['do','last'] : ['judge']);
      assert.equal(cards[0].view.state, 'gaveup');
      assert.equal(j.count.runs, 0);
      assert.equal(j.fails[0].why, 'quota');
      assert.equal(cards[0].view.fails?.[0].idle, true);
      assert.doesNotMatch(calls[1].task, /第 0 次|試了 0 次|after 0 attempt|Попыток: 0/);
      return;
    }
    if (scenario === 'retry take task' || scenario === 'take closed') {
      assert.equal(j.end, 'done');
      assert.deepEqual(events, ['do','judge','take','ended=1']);
      return;
    }
    if (sourceWrites && targetWrites) {
      await until(() => b.orch.conversation.messages.some(m => m.job?.id === id && m.job.view?.state === 'done'), 'target snapshot');
      assert.equal(targetWrites.mock.calls.some(c => c.arguments[0].id === src.id), false);
      assert.equal(sourceWrites.mock.calls.some(c => c.arguments[0].id === dst.id), false);
    }
    if (scenario === 'old readonly' || scenario === 'no receipt readonly') {
      assert.deepEqual(events, ['last']);
      assert.equal(j.count.runs, 0);
      assert.equal(calls[1].access, 'readonly');
      assert.equal(cards[0].view.state, scenario === 'old readonly' ? 'old' : 'mute');
      return;
    }
    if (scenario === 'retry stop') {
      assert.deepEqual(events, ['do','judge']);
      assert.equal(j.end, 'stopped');
      assert.equal(j.count.runs, 1);
      return;
    }
    if (retry) {
      assert.deepEqual(errors, []);
      const expected: Record<string, string> = {
        'retry quota': 'do do last', 'retry once quota': 'do last',
        'retry ok': 'do judge do last', 'judge readonly': 'do judge do last', 'judge lost': 'do judge judge do last',
        'third take': 'do judge do judge take ended=2', 'three failures': 'do judge do judge take ended=2 last',
        'last lost': 'do last last', 'retry once': 'do last', 'nudge ok': 'do nudge last',
        'lost before send': 'do last', 'nudge lost': 'do nudge judge do last',
        'no reporter': 'do judge do last', 'judge declined': 'do judge', 'mine lost': 'do mine mine last',
        'never sent': '', 'judge twice': 'do judge judge last', 'retry tell': 'do judge do', 'last unsent': 'do last',
        'retry take failed': 'do judge take ended=1 judge do last',
      };
      assert.equal(events.join(' '), expected[scenario] ?? 'do judge do last', JSON.stringify({ j, replies, warnings }));
      assert.equal(j.end, ['retry once quota','retry once','three failures','judge declined','never sent','judge twice'].includes(scenario) ? 'failed' : 'done');
      if (scenario === 'never sent') {
        assert.equal(started, 3);
        assert.equal(j.count.runs, 0);
        assert.equal(calls.length, 1);
        return;
      }
      if (scenario === 'mine lost') {
        assert.equal(j.own?.runs, 2);
        assert.equal(j.count.runs, 1);
        assert.equal(j.own?.text, 'OWN');
        assert.match(calls[3].task, /核對|check|провер/i);
        assert.equal(cards[0].view.state, 'bothdone');
        return;
      }
      if (scenario === 'retry reload') assert.equal(j.count.runs, 2);
      assert.equal(cards[0].view.limit, once ? 1 : 3);
      assert.equal(j.count.runs, events.filter(x => x === 'do' || x === 'take').length);
      if (scenario === 'lost before send') {
        assert.equal(started, 2);
        assert.equal(dst.messages.filter(m => m.job?.id === id).length, 1);
      }
      if (scenario === 'last unsent') {
        assert.equal(started, 2);
        assert.equal(j.last?.runs, 1);
        assert.equal(j.last?.state, 'done');
      }
      const phases = events.filter(e => !e.startsWith('ended'));
      assert.equal(calls.length, phases.length + 1);
      for (const [i, role] of phases.entries()) {
        const call = calls[i + 1];
        assert.equal(call.access, role === 'judge' || role === 'nudge' || role === 'last' && j.end === 'failed' ||
          scenario === 'judge readonly' && role !== 'do' ? 'readonly' : 'full');
        if (role === 'judge') {
          assert.match(call.task, /ATTEMPT_FAILED|lost/);
          if (!['no reporter','nudge lost'].includes(scenario)) {
            if (scenario === 'retry blocker') assert.doesNotMatch(call.task, /PARTIAL/);
            else assert.match(call.task, /PARTIAL/);
            assert.match(call.task, /already\.ts/);
          }
        }
      }
      if (events.filter(r => r === 'do').length > 1) {
        if (scenario === 'retry quota') {
          assert.equal(calls[1].agent, 'codex');
          assert.equal(calls[2].agent, 'claude');
          assert.match(calls[2].task, /額度|quota|лимит/i);
          assert.equal((await store.readSaved(dst.id))?.messages.filter(m => m.job).at(-1)?.job?.view?.before, 'codex');
        } else assert.match(calls[phases.lastIndexOf('do') + 1].task, /RECHECK/);
        const completed = await store.readSaved(dst.id);
        assert.equal(completed?.messages.filter(m => m.job).at(-1)?.job?.what, 'again');
        if (scenario.startsWith('retry ')) assert.deepEqual(edited, ['already.ts']);
        if (scenario === 'retry timeout') assert.equal(j.fails[0].why, 'timeout');
        if (scenario === 'retry quota') {
          assert.equal(j.fails[0].why, 'quota');
          assert.ok(quotaDelay && Math.abs(quotaDelay - 60) < 2, String(quotaDelay));
        }
        if (scenario === 'retry blocker') assert.equal(j.fails[0].why, 'blocked');
      }
      if (scenario === 'last lost') assert.match(calls.at(-1)!.task, /核對|check|провер/i);
      if (scenario === 'three failures') assert.match(calls.at(-1)!.task, /ATTEMPT_FAILED[\s\S]*THIRD_FAILED/);
      if (scenario === 'nudge ok') assert.equal(j.count.nudges, 1);
      assert.equal(cards[0].view.state, j.end === 'failed' ? 'gaveup' : scenario === 'third take' ? 'tookdone' : 'done');
      return;
    }
    if (['old','waiting user','no receipt'].includes(scenario)) {
      assert.deepEqual(events, ['take']);
      assert.equal(calls[1].access, 'full');
      assert.equal(j.end, 'done');
      assert.equal(cards[0].view.state, 'tookdone');
      if (scenario === 'waiting user') assert.equal(dst.messages.at(-1)?.questions?.[0].status, 'waiting');
      return;
    }
    const failed = ['correction','disconnect','missing model','last relay readonly','unsaved','error','silent','running loss','reported crash','blocked','tell failure','no watch failure'].includes(scenario);
    const skip = stopping || ['tell','unwatch','source close','no watch failure'].includes(scenario);
    if (stopping) assert.equal(j.stop?.by, scenario === 'tab close' ? 'tab' : scenario === 'stop there' ? 'there' : 'card');
    if (scenario === 'follow up') {
      await until(() => calls.length === 3, 'queued work remains');
      assert.match(calls.pop()!.task, /FOLLOW_UP/);
    }
    assert.equal(j.end, stopping ? 'stopped' : failed ? 'failed' : 'done', JSON.stringify({ j, events, warnings }));
    if (scenario === 'queued loss') {
      assert.deepEqual(events, ['do','last']);
      assert.equal(j.host, store.windows!.id);
      assert.equal(j.count.runs, 1);
      return;
    }
    if (scenario === 'team deliver') {
      assert.equal(j.quote, quote);
      // The source chat also synthesizes the replies to an all-member message.
      const received = calls.filter(c => c.once);
      assert.ok(received[0].task.includes(quote));
      assert.deepEqual(received.map(c => c.agent), ['claude','codex','codex','claude',j.from.member]);
      await until(() => existsSync(join(desk.files['closed'], id + '.json')), 'archived team delivery');
      assert.equal((await desk.files.list()).length, 0);
      assert.equal(readdirSync(desk.files['closed']).filter(f => f.endsWith('.json')).length, 1);
      assert.deepEqual(events, ['worker','worker','check','last']);
      assert.ok((early as { error: string }).error);
      assert.equal((final as { accepted: boolean }).accepted, true);
      assert.equal(j.report?.text, 'AFTER_CHECK');
      assert.match(calls.at(-1)!.task, /AFTER_CHECK/);
      assert.doesNotMatch(calls.at(-1)!.task, /TOO_EARLY/);
      return;
    }
    if (relay) {
      assert.deepEqual(events, ['do','last','relay']);
      assert.equal(calls.length, 4);
      assert.equal(calls[3].agent, 'codex');
      assert.match(calls[3].task, /please check/);
      assert.equal(calls[3].access, failed ? 'readonly' : 'full');
      assert.equal(replies.at(-1)?.error, 'Unavailable for this turn');
      assert.equal(src.messages.find(m => m.agent === 'codex' && m.jobRun)?.jobRun?.id, id);
      return;
    }
    if (ahead) {
      assert.deepEqual(events, scenario === 'last fallback' ? ['do','last','followup'] : ['do','last']);
      const received = [...steering, ...calls.slice(3).map(c => c.task)];
      assert.equal(received.length, 1);
      assert.match(received[0], /HOLD_MERGE/);
      assert.equal(a.queue.length, 0);
      assert.equal(src.messages.filter(m => m.role === 'user' && m.parts.some(p => p.type === 'text' && p.text === 'HOLD_MERGE')).length, 1);
      return;
    }
    if (scenario === 'disconnect') assert.equal(b.orch.conversation.sessions.codex, undefined);
    if (scenario === 'missing model') assert.equal(b.orch.conversation.sessions.codex?.id, 'old');
    if (scenario === 'running loss') assert.equal(j.fails.at(-1)?.why, 'gone');
    assert.deepEqual(events, scenario === 'silent' ? ['do','nudge','last'] : skip ? ['do'] : ['do','last']);
    assert.equal(calls.length, (many ? 2 : 1) + events.length);
    const first = calls[many ? 2 : 1], last = calls.at(-1)!;
    assert.equal(first.agent, scenario === 'named' || scenario === 'one speaker' ? 'claude' : 'codex');
    if (scenario === 'one speaker' || scenario === 'no speakers') {
      assert.ok(calls[0].tools.includes('hand_over'));
      const candidate = replies[0].chats.find((row: { number: number }) => row.number === number);
      assert.ok(candidate);
      if (scenario === 'one speaker') {
        assert.ok(!('user' in candidate) && !('reply' in candidate));
        assert.doesNotMatch(JSON.stringify([replies, calls, j, cards]), /HIDDEN_A|HIDDEN_Q/);
      } else assert.equal(candidate.user, 'ORIGINAL');
    }
    assert.ok(first.task.includes(quote));
    assert.ok(first.task.includes(scenario === 'result' ? 'ORIGINAL' : 'TASK-'));
    assert.equal(first.access, scenario === 'readonly' ? 'readonly' : 'full');
    assert.ok(!first.task.includes('UNRELATED'));
    assert.equal(cards[0].view.who, first.agent);
    const mark = b.orch.conversation.messages.find(m => m.job?.id === id)?.job;
    if (scenario === 'integrate') {
      assert.ok(mark);
      assert.equal(mark.task, first.task.includes('TASK-claude') ? 'TASK-claude @all' : 'TASK-codex @all');
    }
    if (scenario === 'result') {
      assert.equal(cards[0].task, '');
      assert.equal(cards[0].view.of, 'ORIGINAL');
      assert.equal(mark?.view?.of, 'ORIGINAL');
    }
    if (scenario === 'unwatch') {
      // The last save of this chat follows the end of the job by a moment.
      const saved = async () => (await store.readSaved(dst.id))?.messages.find(m => m.job?.id === id)?.job?.view?.unwatched;
      for (let i = 0; i < 100 && !await saved(); i++) await new Promise(r => setTimeout(r, 20));
      assert.equal(await saved(), true);
    }
    if (scenario === 'error') {
      assert.equal(cards[0].view.fails?.[0].why, 'exit');
      assert.equal(cards[0].view.fails?.[0].text, undefined);
    }
    if (scenario === 'correction') {
      assert.equal(j.report?.status, 'blocked');
      assert.equal(j.fails.at(-1)?.text, 'CHECK_FAILED');
      assert.doesNotMatch(last.task, /PREMATURE|INVALID/);
    }
    if (!skip) {
      assert.equal(last.access, failed || scenario.endsWith('readonly') ? 'readonly' : 'full');
      assert.equal(last.agent, j.from.member);
      if (scenario === 'missing model') assert.match(last.task, /model not found/);
      if (scenario === 'reported crash') {
        assert.match(j.fails.at(-1)?.text ?? '', /after tool/);
        assert.match(last.task, /after tool/);
        assert.doesNotMatch(last.task, /DELIVERED/);
      }
      if (scenario === 'edited files') {
        assert.deepEqual(j.report?.files, ['changed.ts','also.ts']);
        assert.match(last.task, /(?:edited files|修改的檔案|менял файлы)[:：] ?changed\.ts, also\.ts/);
      }
      if (!failed) assert.match(last.task, /DELIVERED[\s\S]*changed\.ts/);
      assert.doesNotMatch(last.task + JSON.stringify(j), /PRIVATE_VALUE|Q7/);
    }
    if (scenario === 'readonly') {
      assert.equal(replies[0].chats[0].user, 'ORIGINAL');
      assert.match(replies[0].note, /^Nothing was sent/);
    }
    if (scenario === 'secret') assert.equal(replies.filter(r => r.error?.includes('confidential')).length, 2);
    if (!failed && !skip) assert.equal(replies.filter(r => r.accepted).length, 2);
    if (scenario === 'integrate') assert.ok(replies.some(r => /here.*report_back/.test(r.error)));
    assert.ok(replies.some(r => r.error === 'Unavailable for this turn' || /here.*report_back/.test(r.error)));
    assert.deepEqual(warnings, []);
  });
}

// Drive the controller rather than calling the desk directly. The mock panels have independent
// sessions, so a stop or a queue action addressed to the wrong chat is observable here.
for (const action of ['withdraw', 'stop', 'unwatch and close', 'phone stop', 'restart', 'busy',
  'legacy restore', 'legacy history', 'legacy sidebar', 'changed access',
  'closed', 'restore background', 'dormant close', 'away reply', 'away from sender', 'away secret', 'away stop'] as const) {
  numberTest('hand-over controller: ' + action, async t => {
    const { Controller } = await import('../host/controller');
    const { dir } = numberFixture(t);
    const old = { path: vscode.mock.workspaceDir, remote: vscode.env.remoteName, settings: vscode.mock.settings };
    vscode.mock.workspaceDir = dir;
    vscode.env.remoteName = undefined;
    vscode.mock.settings = { 'harness.routing.classifier': 'heuristic', 'harness.language': 'en' };
    const make = () => new Controller({
      subscriptions: [], extensionUri: vscode.Uri.file(resolve(__dirname, '..')),
      globalStorageUri: vscode.Uri.file(join(dir, 'profile')), storageUri: vscode.Uri.file(join(dir, 'workspace')),
      globalState: vscode.memento(), workspaceState: vscode.memento(), secrets: vscode.secretStorage(),
    } as any, { ...vscode.window.createOutputChannel(), warn: () => {} } as any, join(dir, 'private'));
    const localJob = action === 'away from sender';
    const away = action.startsWith('away ');
    const legacy = action.startsWith('legacy ');
    const full = { profile: 'balanced' as const, autopilot: false, mode: 'auto' as const, autonomy: 'full' as const };
    const hidden = legacy || action === 'changed access' || away || action === 'closed' || action === 'restore background' || action === 'dormant close';
    let tabClosed: ((e: { closed: unknown[] }) => void) | undefined;
    const groups = vscode.window.tabGroups as any;
    if (action === 'dormant close') {
      groups.onDidChangeTabs = (cb: typeof tabClosed) => { tabClosed = cb; return { dispose() {} }; };
      t.after(() => { delete groups.onDidChangeTabs; delete groups.all; });
    }
    let ctrl = make();
    if (legacy) {
      await ctrl['context'].globalState.update('harness.prefs', full);
      ctrl['sidebar'].prefs = full;
    }
    const other = away ? make() : undefined;
    const observed: string[] = [], answers: string[] = [];
    const secretValue = 'NEVER_FORWARD';
    let unblock!: () => void;
    const wait = new Promise<void>(resolve => { unblock = resolve; });
    t.after(async () => {
      unblock();
      if (other) { await other.shutdown(); other.dispose(); }
      await ctrl.shutdown();
      ctrl.dispose();
      vscode.mock.workspaceDir = old.path;
      vscode.mock.settings = old.settings;
      vscode.env.remoteName = old.remote;
    });
    const store = ctrl['store'], desk = ctrl['desk']!;
    await store.ready;
    const panels = [vscode.fakePanel(), vscode.fakePanel()];
    const [a, b] = panels.map(panel => {
      const s = ctrl['createSession']('panel');
      ctrl['bindPanel'](s, panel as any);
      ctrl['connectPanel'](s, panel as any);
      return s;
    });
    const src = a.orch.conversation, dst = b.orch.conversation;
    const calls: string[] = [];
    for (const agent of ['claude', 'codex']) {
      ctrl['statuses'][agent] = { id: agent, installed: true, version: '3.0.0' };
      const adapter = ctrl['adapters'][agent];
      adapter.readLimits = async () => undefined;
      if (away) adapter.userQuestions = () => 'interactive';
      adapter.run = async (req, _emit, signal) => {
        if (!req.once && req.turn?.task.includes('BUSY')) {
          calls.push('busy');
          await wait;
        } else if (!req.once) {
          calls.push('send');
          const number = store.numbers!.get(dst.id);
          await new Promise(resolve => req.memberTool!('hand_over', { chat: number, member: 'codex', task: 'TASK', after: 'go' },
            value => { resolve(value); return true; }));
        } else if (agent === 'codex') {
          calls.push('do');
          observed.push(req.autonomy);
          if (away) {
            const finish = req.askUser!([{ id: 'q', prompt: 'Ask?', options: [], multiple: false, allowOther: true,
              secret: action === 'away secret' }], value => {
              answers.push(JSON.stringify(value));
              queueMicrotask(() => finish(true));
              return true;
            });
          }
          if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
          return { ok: false, text: '', stopped: true };
        } else calls.push('last');
        return { ok: true, text: 'ok' };
      };
      if (other) {
        other['statuses'][agent] = ctrl['statuses'][agent];
        other['adapters'][agent].run = adapter.run;
        other['adapters'][agent].userQuestions = adapter.userQuestions;
        other['adapters'][agent].readLimits = adapter.readLimits;
      }
      for (const c of [src, dst]) c.messages.push({ id: agent, agent, role: 'agent', status: 'done',
        createdAt: Date.now(), parts: [{ type: 'text', text: 'previous answer' }] });
    }
    if (hidden && !legacy && action !== 'closed') dst.prefs = { ...b.prefs, mode: 'auto', autonomy: 'full' };
    for (const c of tabClosed ? [dst, src] : [src, dst]) {
      await store.use(c, () => store.save(c, false));
      await store.numbers!.assign(c.id);
    }
    if (action === 'changed access') {
      await panels[1].webview.send({ type: 'prefs', prefs: { ...full, autonomy: 'readonly' } });
      panels[1].dispose();
      await store.drain();
      assert.equal((await store.readSaved(dst.id))?.prefs?.autonomy, 'readonly');
    }
    const target = ctrl['target'];
    if (hidden) {
      if (action === 'legacy sidebar') ctrl['sidebar'].orch.load((await store.load(dst.id))!);
      ctrl['sessions'].delete(b);
      b.panel = undefined;
      const n = store.numbers!.get(dst.id)!;
      if (tabClosed) groups.all = [{ tabs: [{ input: { viewType: 'mainThreadWebview-harness.panel' }, label: '#' + n + ' Same' }] }];
      await store.windows!.update([src.id], ctrl['tabChats']());
      if (other) {
        await other['store'].ready;
        await other['store'].refresh();
        t.mock.method(other as any, 'tabChats', () => localJob ? [] : [dst.id]);
        if (action === 'away secret') {
          const peer = other['createSession']('panel');
          other['bindPanel'](peer, vscode.fakePanel() as any);
          await other['store'].numbers!.assign(peer.orch.conversation.id);
        }
        await other['store'].windows!.update([], localJob ? [] : [dst.id]);
      }
    }
    const queued = action === 'withdraw' || action === 'busy';
    const busy = queued && panels[1].webview.send({ type: 'send', text: 'BUSY', to: ['codex'], prefs: b.prefs });
    if (queued) await until(() => calls.includes('busy'), 'other work');
    await panels[0].webview.send({ type: 'send', text: 'REQUEST #' + store.numbers!.get(dst.id), to: ['claude'], prefs: a.prefs });
    const card = src.messages.flatMap(m => m.jobs ?? [])[0];
    assert.ok(card);
    const id = card.id;
    if (queued) {
      await until(() => desk.view(dst.id).queue.some(q => q.id === id), 'job in queue');
      if (action === 'withdraw') await panels[1].webview.send({ type: 'unqueue', id });
      unblock();
      await busy;
    }
    if (action !== 'withdraw') {
      await until(() => calls.includes('do'), 'receiver started', 2500);
      if (hidden) {
        const owner = localJob ? ctrl : other ?? ctrl;
        const live = owner['owner'](dst.id)!;
        assert.ok(live);
        assert.equal(live.kind, action === 'legacy sidebar' ? 'sidebar' : 'background');
        assert.equal(ctrl['target'], target);
        assert.equal(live.panel, undefined);
        assert.equal(observed[0], legacy || action === 'changed access' || action === 'closed' ? 'readonly' : 'full');
        await until(() => desk.view(src.id).jobs[id]?.state === (away ? 'needsyou' : 'quiet'), 'background state');
        if (other) {
          assert.equal(desk.view(src.id).jobs[id].remote, localJob ? undefined : true);
          if (action === 'away secret') assert.ok(desk.view(src.id).jobs[id].peer);
          const observer = localJob ? other : ctrl;
          if (localJob) {
            const tab = observer['createSession']('panel');
            const panel = vscode.fakePanel();
            observer['bindPanel'](tab, panel as any);
            observer['connectPanel'](tab, panel as any);
            await observer['openChat'](tab, dst.id, false);
          } else {
            // No window has its tab any more, so the card opens it here instead of going there (P01S34C04).
            await other['store'].windows!.update([]);
            await panels[0].webview.send({ type: 'job', chat: src.id, job: id, action: 'open' });
          }
          const seen = await until(() => observer['owner'](dst.id), 'observer opened');
          const state = () => observer['viewState'](seen, true);
          await until(() => state().away && state().conversation.messages.some(m => m.jobRun &&
            m.status === 'streaming' && m.questions?.some(q => q.status === 'waiting')), 'live remote question');
          assert.equal(state().historyBlock, 'busy');
          assert.equal(observer['viewState'](seen, false).away, undefined);
          const run = state().conversation.messages.find(m => m.status === 'streaming' && m.jobRun)!;
          assert.equal(state().away?.peer, desk.view(src.id).jobs[id].peer);
          const ordinary = { ...state().conversation, messages: [{ ...run, jobRun: undefined }] };
          assert.equal(desk.away(ordinary), undefined);
          assert.equal(state().running, true);
          const stopped = t.mock.method(live.orch, 'stopJob');
          const cardId = run.questions![0].id;
          const reply = (q: string, value: string) => observer['handle'](seen, { type: 'answerQuestion', cardId: q,
            reply: { answers: { q: { options: [], text: value } } } });
          const stop = (msg: string) => observer['handle'](seen, { type: 'stop', only: [msg] });
          await reply('expired', secretValue);
          await stop('expired');
          assert.equal((await desk.files.read(id))?.stop, undefined);
          if (action === 'away reply' || localJob) {
            await Promise.all([reply(cardId, 'ACCEPT'), reply(cardId, 'IGNORE')]);
            await until(() => answers.length, 'answer consumed');
            await reply(cardId, secretValue);
            assert.equal(answers.length, 1);
            assert.match(answers[0], /ACCEPT|IGNORE/);
          } else {
            if (action === 'away secret') {
              assert.deepEqual((await desk.files.read(id))?.waiting?.cards, []);
              await reply(cardId, secretValue);
              assert.equal((await desk.files.read(id))?.answer, undefined);
            }
            assert.deepEqual(answers, []);
          }
          assert.ok(!JSON.stringify(await desk.files.read(id)).includes(secretValue));
          assert.ok(!JSON.stringify(desk.view(src.id)).includes(secretValue));
          await Promise.all([stop(run.id), stop(run.id)]);
          await until(() => stopped.mock.callCount(), 'remote stop');
          assert.equal(stopped.mock.callCount(), 1);
        } else if (tabClosed) {
          const tab = groups.all[0].tabs[0];
          tabClosed({ closed: [tab] });
          await new Promise(r => setTimeout(r, 100));
          assert.equal((await desk.files.read(id))?.stop, undefined);
          groups.all = [{ tabs: [{ ...tab, label: '#12 Same' }] }];
          tabClosed({ closed: [tab] });
        } else {
          if (action === 'legacy sidebar') {
            assert.equal(live, ctrl['sidebar']);
          } else if (action === 'legacy restore' || action === 'restore background')
            await ctrl.restorePanel(vscode.fakePanel() as any, { conversationId: dst.id, prefs: full });
          else await ctrl['openChat'](a, dst.id, false);
          assert.equal(ctrl['owner'](dst.id), live);
          assert.equal([...ctrl['sessions']].filter(s => s.orch.conversation.id === dst.id).length, 1);
          if (legacy) {
            assert.deepEqual(live.prefs, full);
            assert.equal(live.orch.conversation.prefs, undefined);
          }
          if (action !== 'legacy sidebar') {
            assert.ok(live.panel);
            await until(() => desk.view(src.id).jobs[id]?.state === 'opened', 'background joined');
          }
          await desk.action(src.id, id, 'stop');
        }
        await until(() => !!card.view.state.startsWith('stopped'), 'stopped the same live job');
        assert.deepEqual(calls, ['send','do']);
        assert.ok(!JSON.stringify(await desk.files.read(id)).includes(secretValue));
        return;
      }
      if (action === 'restart') {
        await ctrl.shutdown();
        ctrl.dispose();
        await until(() => !b.job, 'released old execution lease');
        ctrl = make();
        await ctrl['store'].ready;
        const restored = ctrl['createSession']('panel');
        ctrl['bindPanel'](restored, vscode.fakePanel() as any);
        await restored.load(await ctrl['store'].load(src.id));
        ctrl['desk']!.notify();
        await until(() => ctrl['desk']!.view(src.id).jobs[id]?.state === 'paused', 'both pages interrupted');
        assert.equal(ctrl['desk']!.view(src.id).jobs[id]?.stage, 'half');
        assert.equal((await ctrl['desk']!.files.read(id))?.hold, 'restart');
        assert.deepEqual(calls, ['send','do']);
        return;
      }
      if (action === 'unwatch and close') {
        await panels[0].webview.send({ type: 'job', chat: src.id, job: id, action: 'unwatch' });
        await until(() => desk.view(dst.id).jobs[id]?.unwatched, 'receiver knows about unwatch');
        panels[1].dispose();
      } else if (action === 'phone stop') {
        await ctrl['telegramTarget'](b).post({ type: 'stop' });
      } else if (action === 'busy') {
        await panels[0].webview.send({ type: 'job', chat: src.id, job: id, action: 'stop' });
      } else {
        const runs = dst.messages.filter(m => m.status === 'streaming').map(m => m.id);
        await panels[1].webview.send({ type: 'stop', chat: dst.id, runs, tasks: [] });
      }
    }
    await until(() => ['withdrawn','stopped','stoppedthere','gaveup'].includes(card.view.state), 'card settled');
    const job = (await desk.files.read(id))!;
    assert.equal(job.end, action === 'withdraw' ? 'withdrawn' : 'stopped');
    if (action !== 'withdraw') assert.equal(job.stop?.by, action === 'unwatch and close' ? 'tab' : action === 'busy' ? 'card' : 'there');
    assert.deepEqual(calls, [...(queued ? ['busy'] : []), 'send', ...(action === 'withdraw' ? [] : ['do'])]);
  });
}
