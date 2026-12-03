// The editor panel after a window reload: VS Code restores it through the panel serializer, and the chat it showed is
// on disk even if the reload came mid-run. `vscode` is mocked; stand-in CLIs never spend quota.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { newConversation } from '../core/orchestrator';
import { chatMissingNote, panelMemory, readPanelMemory } from '../core/restore';
import type { Conversation, ViewState } from '../core/types';
import { activate, deactivate } from '../extension';
import { ConversationStore } from '../host/store';
import { fakeCli } from './helpers';
import * as vscode from './vscode-mock';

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

/** A promise the test opens by hand: through `vscode.mock.fsGate` it holds a read or write exactly until then. */
function gate() {
  let open!: () => void;
  const held = new Promise<void>((r) => (open = r));
  return { held, open };
}

const PREFS = { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: false } as const;

/**
 * A stand-in CLI that answers `--version`, quota and model-list queries, then stays silent: a run that never sends a
 * token. A node script, so it runs on Windows too (`cli.cmd` is the shim npm would write).
 */
function silentCli(): string {
  const bin = join(mkdtempSync(join(tmpdir(), 'harness-silent-')), 'cli');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.0.0-fake'); process.exit(0); }
// Quota and model-list queries (\`-p /usage\`, \`codex app-server\`, \`-p --input-format …\`, \`gemini models\`).
if (args[0] === 'app-server' || args[0] === 'models' || (args[0] === '-p' && (args[1] === '/usage' || args[1] === '--input-format'))) process.exit(0);
setTimeout(() => {}, 30_000);
`,
  );
  chmodSync(bin, 0o755);
  if (process.platform === 'win32') writeFileSync(`${bin}.cmd`, '@node "%~dp0\\cli" %*\r\n');
  return bin;
}

function chat(title: string): Conversation {
  const c = newConversation();
  c.title = title;
  c.messages.push({ id: randomUUID(), role: 'user', parts: [{ type: 'text', text: title }], status: 'done', createdAt: Date.now() });
  return c;
}

/**
 * Activates the extension on a workspace whose storage already holds `saved` (the window's last chat: `last`).
 * The sidebar view opens too, as in VS Code.
 */
function startHost(
  opts: { saved?: Conversation[]; last?: string; settings?: Record<string, unknown>; fsGate?: typeof vscode.mock.fsGate } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'harness-restore-'));
  vscode.mock.workspaceDir = join(root, 'project');
  mkdirSync(vscode.mock.workspaceDir);
  vscode.mock.warnings = [];
  vscode.mock.fsGate = opts.fsGate;
  vscode.mock.settings = {
    'harness.agents.claude.path': fakeCli('claude-stream.jsonl'),
    'harness.agents.codex.path': fakeCli('codex-stream.jsonl'),
    'harness.agents.gemini.path': fakeCli('gemini-stream.jsonl'),
    'harness.routing.classifier': 'heuristic',
    'harness.language': 'en',
    ...opts.settings,
  };
  const chats = join(root, 'workspace', 'conversations');
  mkdirSync(chats, { recursive: true });
  const workspaceState = vscode.memento();
  for (const c of opts.saved ?? []) writeFileSync(join(chats, `${c.id}.json`), JSON.stringify(c));
  void workspaceState.update('harness.conversations', (opts.saved ?? []).map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt })));
  if (opts.last) void workspaceState.update('harness.lastConversation', opts.last);
  const context: any = {
    subscriptions: [],
    extensionUri: vscode.Uri.file(resolve(__dirname, '..')),
    globalStorageUri: vscode.Uri.file(join(root, 'global')),
    storageUri: vscode.Uri.file(join(root, 'workspace')),
    globalState: vscode.memento(),
    workspaceState,
    secrets: vscode.secretStorage(),
  };
  activate(context);
  const sidebar = vscode.fakeWebview();
  vscode.mock.viewProviders.get('harness.chat').resolveWebviewView({ webview: sidebar, onDidDispose: () => {} });
  const states = (w: ReturnType<typeof vscode.fakeWebview>) => w.posted.filter((m) => m.type === 'state').map((m) => m.state as ViewState);
  const onDisk = (id: string): Conversation | undefined => {
    const f = join(chats, `${id}.json`);
    return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : undefined;
  };
  const restore = (state: unknown) => {
    const panel = vscode.fakePanel();
    const done = vscode.mock.panelSerializers.get('harness.panel').deserializeWebviewPanel(panel, state) as Promise<void>;
    return { panel, done };
  };
  const dispose = () => {
    for (const d of context.subscriptions) d.dispose?.();
  };
  return { context, sidebar, states, onDisk, restore, dispose };
}

test('restore: the panel comes back on the chat it showed, even when the window last saved another', async () => {
  const x = chat('X');
  const y = chat('Y');
  const { context, states, restore, dispose } = startHost({ saved: [x, y], last: x.id });
  assert.ok(vscode.mock.panelSerializers.has('harness.panel'));

  // Y's file is held: while it is on its way, the panel must not have its webview (it would show X).
  const readY = gate();
  let readingY = false;
  vscode.mock.fsGate = (op, p) => {
    if (op !== 'read' || !p.endsWith(`${y.id}.json`)) return undefined;
    readingY = true;
    return readY.held;
  };
  // VS Code restores the panel right after activation: the last chat (X) is still loading.
  const { panel, done } = restore({ draft: 'half a thought', conversationId: y.id, newChat: false });
  await until(() => readingY || undefined, 'reading Y');
  await panel.webview.send({ type: 'ready' });
  assert.equal(states(panel.webview).length, 0, 'nothing reaches the panel before Y is loaded');
  readY.open();
  await done;
  assert.match(panel.webview.html, /Content-Security-Policy/, 'the restored panel got the chat UI');
  await panel.webview.send({ type: 'ready' });
  const first = states(panel.webview)[0];
  assert.equal(first?.conversation.id, y.id);
  assert.ok(
    states(panel.webview).every((s) => s.conversation.id === y.id),
    'X never shows in the panel',
  );
  assert.equal(first.chatMissing, undefined);
  assert.equal(context.workspaceState.get('harness.lastConversation'), y.id);
  dispose();
});

test('restore: a chat that is gone keeps the startup chat and marks the panel, with no dialog', async () => {
  const x = chat('X');
  const z = chat('Z');
  const { sidebar, states, restore, dispose } = startHost({ saved: [x, z], last: x.id });
  const { panel, done } = restore({ draft: 'for a deleted chat', conversationId: 'deleted-meanwhile' });
  await done;
  await panel.webview.send({ type: 'ready' });
  const s = states(panel.webview).at(-1)!;
  assert.equal(s.conversation.id, x.id);
  assert.equal(s.chatMissing, true);
  assert.deepEqual(vscode.mock.warnings, []);
  await sidebar.send({ type: 'ready' });
  assert.equal(states(sidebar).at(-1)!.chatMissing, undefined, 'only that panel carries the note');

  // A message sent from the sidebar leaves the panel's draft, and its note, alone.
  await sidebar.send({ type: 'send', text: '@claude hello', prefs: PREFS });
  await panel.webview.send({ type: 'ready' });
  assert.equal(states(panel.webview).at(-1)!.chatMissing, true, 'the note stays with the draft it is about');

  // A new chat, then another chat, picked in the sidebar: the panel's draft is still the one the note is about.
  await sidebar.send({ type: 'newChat' });
  await sidebar.send({ type: 'openChat', id: z.id });
  await panel.webview.send({ type: 'ready' });
  const after = states(panel.webview).at(-1)!;
  assert.equal(after.conversation.id, z.id);
  assert.equal(after.chatMissing, true, 'switching chats elsewhere leaves the note alone');

  // The panel takes the note over (it keeps it with its draft): the host's mark goes.
  await panel.webview.send({ type: 'dropChatMissing' });
  await panel.webview.send({ type: 'ready' });
  assert.equal(states(panel.webview).at(-1)!.chatMissing, undefined);
  dispose();
});

test('restore: an unsent new chat comes back empty with its draft, not as the last saved chat', async () => {
  const x = chat('X');
  const { context, states, restore, dispose } = startHost({ saved: [x], last: x.id });
  // Its id is in the memory, but it was never saved.
  const { panel, done } = restore({ draft: 'not sent yet', conversationId: randomUUID(), newChat: true });
  await done;
  panel.webview.send({ type: 'ready' });
  const s = await until(() => states(panel.webview).at(-1), 'panel state');
  assert.notEqual(s.conversation.id, x.id);
  assert.equal(s.conversation.messages.length, 0);
  assert.equal(s.chatMissing, undefined, 'no note: nothing was lost');
  assert.equal(context.workspaceState.get('harness.lastConversation'), undefined);
  dispose();
});

test('restore: a new chat saved just before the reload comes back, though its view still saw it empty', async () => {
  // The first message was saved (and made the last chat); the reload came before the view heard of it.
  const y = chat('Y');
  const { states, restore, dispose } = startHost({ saved: [y], last: y.id });
  const { panel, done } = restore({ draft: '', conversationId: y.id, newChat: true });
  await done;
  await panel.webview.send({ type: 'ready' });
  const s = states(panel.webview).at(-1)!;
  assert.equal(s.conversation.id, y.id);
  assert.equal(s.conversation.messages.length, 1);
  assert.equal(s.chatMissing, undefined);
  dispose();
});

test('restore: a reply stopped by the reload shows its tools stopped too', async () => {
  const t = chat('T');
  t.messages.push({
    id: randomUUID(),
    role: 'agent',
    agent: 'claude',
    parts: [{ type: 'tool', id: 'tool-1', name: 'Bash', detail: 'npm test', status: 'running' }],
    status: 'streaming',
    createdAt: Date.now(),
  });
  const { sidebar, states, dispose } = startHost({ saved: [t], last: t.id });
  await sidebar.send({ type: 'ready' });
  const s = await until(() => {
    const st = states(sidebar).at(-1);
    return st?.conversation.id === t.id ? st : undefined;
  }, 'T loaded');
  const reply = s.conversation.messages[1];
  assert.equal(reply.status, 'stopped');
  assert.deepEqual(
    reply.parts.map((p) => p.type === 'tool' && p.status),
    ['error'],
    'no tool spins under a stopped reply',
  );
  dispose();
});

test('restore: a panel closed while it is being restored leaves the chat on screen alone', async () => {
  const x = chat('X');
  const y = chat('Y');
  const { context, sidebar, states, restore, dispose } = startHost({ saved: [x, y], last: x.id });
  await sidebar.send({ type: 'ready' });
  await until(() => (states(sidebar).at(-1)?.conversation.id === x.id ? true : undefined), 'X loaded');
  // An unsent new chat (never saved), then a saved chat: each read is held while the panel closes.
  for (const memory of [{ conversationId: randomUUID(), newChat: true }, { conversationId: y.id }]) {
    const read = gate();
    let reading = false;
    vscode.mock.fsGate = (op, p) => {
      if (op !== 'read' || !p.endsWith(`${memory.conversationId}.json`)) return undefined;
      reading = true;
      return read.held;
    };
    const { panel, done } = restore({ draft: 'half a thought', ...memory });
    await until(() => reading || undefined, 'reading the remembered chat');
    panel.dispose();
    read.open();
    await done;
    vscode.mock.fsGate = undefined;
    assert.equal(panel.webview.html, '', 'the closed panel never got the chat UI');
    await sidebar.send({ type: 'ready' });
    assert.equal(states(sidebar).at(-1)!.conversation.id, x.id, 'the sidebar keeps X');
    assert.equal(context.workspaceState.get('harness.lastConversation'), x.id);
  }
  dispose();
});

test('restore: a panel closed while the last chat is still loading changes nothing either', async () => {
  const x = chat('X');
  const readX = gate();
  let readingX = false;
  const { context, sidebar, states, restore, dispose } = startHost({
    saved: [x],
    last: x.id,
    // The window's own start reads X: held from the first moment.
    fsGate: (op, p) => {
      if (op !== 'read' || !p.endsWith(`${x.id}.json`)) return undefined;
      readingX = true;
      return readX.held;
    },
  });
  await until(() => readingX || undefined, 'loading X');
  // A memory without an id (a view that never got a chat): nothing to read, so only the wait for X is left.
  const { panel, done } = restore({ draft: 'half a thought', newChat: true });
  panel.dispose();
  readX.open();
  await done;
  vscode.mock.fsGate = undefined;
  assert.equal(panel.webview.html, '', 'the closed panel never got the chat UI');
  await sidebar.send({ type: 'ready' });
  assert.equal(states(sidebar).at(-1)!.conversation.id, x.id, 'the sidebar keeps X');
  assert.equal(context.workspaceState.get('harness.lastConversation'), x.id);
  dispose();
});

test('restore: one editor panel; a second restored panel closes', async () => {
  const { restore, dispose } = startHost();
  const a = restore({});
  const b = restore({});
  await Promise.all([a.done, b.done]);
  assert.equal(a.panel.disposed, false);
  assert.equal(b.panel.disposed, true);
  dispose();
});

test('restore: a chat that is running keeps the screen; the run is on disk before its first token', async () => {
  const y = chat('Y');
  const { sidebar, states, onDisk, restore, dispose } = startHost({ saved: [y], settings: { 'harness.agents.claude.path': silentCli() } });
  sidebar.send({ type: 'ready' });
  await until(() => (states(sidebar).at(-1)?.agents.every((a) => a.installed) ? true : undefined), 'agents detected');
  sidebar.send({ type: 'send', text: '@claude think about it', prefs: { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: false } });
  const running = await until(() => (states(sidebar).at(-1)?.running ? states(sidebar).at(-1) : undefined), 'run started');
  const id = running.conversation.id;

  // Claude hasn't said a word, and the chat is already written: the CEO's message and Claude's bubble.
  const saved = await until(() => onDisk(id), 'saved before the first token');
  assert.equal(saved.messages[0].role, 'user');
  assert.equal(saved.messages[1].agent, 'claude');
  assert.equal(saved.messages[1].status, 'streaming');

  const { panel, done } = restore({ conversationId: y.id });
  await done;
  panel.webview.send({ type: 'ready' });
  const s = await until(() => states(panel.webview).at(-1), 'panel state');
  assert.equal(s.conversation.id, id, 'the running chat stays');
  assert.equal(s.running, true);
  dispose();
});

test('history: opening the chat already on screen leaves its run alone', async () => {
  const { sidebar, states, onDisk, dispose } = startHost({ settings: { 'harness.agents.claude.path': silentCli() } });
  await sidebar.send({ type: 'ready' });
  await until(() => (states(sidebar).at(-1)?.agents.every((a) => a.installed) ? true : undefined), 'agents detected');
  sidebar.send({ type: 'send', text: '@claude think about it', prefs: PREFS });
  const running = await until(() => (states(sidebar).at(-1)?.running ? states(sidebar).at(-1) : undefined), 'run started');
  const id = running.conversation.id;
  // The copy saved when the run started is in the history now; clicking it must not swap it in.
  await until(() => onDisk(id), 'saved at the start');
  await sidebar.send({ type: 'openChat', id });
  await sidebar.send({ type: 'ready' });
  const s = states(sidebar).at(-1)!;
  assert.equal(s.running, true);
  assert.equal(s.conversation.messages[1].status, 'streaming');
  dispose();
});

test('history: a chat deleted right after its run stays deleted', async () => {
  const { sidebar, states, onDisk, dispose } = startHost();
  await sidebar.send({ type: 'ready' });
  await until(() => (states(sidebar).at(-1)?.agents.every((a) => a.installed) ? true : undefined), 'agents detected');
  sidebar.send({ type: 'send', text: '@claude hello', prefs: PREFS });
  const s = await until(() => {
    const st = states(sidebar).at(-1);
    return st && !st.running && st.conversation.messages.at(-1)?.status === 'done' ? st : undefined;
  }, 'run settled');
  const id = s.conversation.id;
  assert.notEqual(onDisk(id)?.messages.at(-1)?.status, 'done', 'the write after the run is still waiting');
  await sidebar.send({ type: 'deleteChat', id });
  // Past the write's 300 ms delay.
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(onDisk(id), undefined);
  await sidebar.send({ type: 'ready' });
  assert.ok(!states(sidebar).at(-1)!.history.some((e) => e.id === id), 'not back in the history');
  dispose();
});

test('saving: a message still routing is on disk', async () => {
  const silent = silentCli();
  const { sidebar, states, onDisk, dispose } = startHost({
    settings: {
      'harness.agents.claude.path': silent,
      'harness.agents.codex.path': silent,
      'harness.agents.gemini.path': silent,
      'harness.routing.classifier': 'llm',
    },
  });
  sidebar.send({ type: 'ready' });
  await until(() => (states(sidebar).at(-1)?.agents.every((a) => a.installed) ? true : undefined), 'agents detected');
  sidebar.send({ type: 'send', text: 'who should take this?', prefs: { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: false } });
  const s = await until(() => (states(sidebar).at(-1)?.running ? states(sidebar).at(-1) : undefined), 'routing');
  assert.equal(s.conversation.messages[1].status, 'routing', 'the router is still waiting for its classifier');
  const saved = await until(() => onDisk(s.conversation.id), 'saved while routing');
  assert.equal(saved.messages[1].status, 'routing');
  dispose();
});

test('saving: mid-relay, the reply that handed over is on disk', async () => {
  // Codex answers and calls Claude, who stays silent.
  const { sidebar, states, onDisk, dispose } = startHost({
    settings: { 'harness.agents.codex.path': fakeCli('codex-handoff.jsonl'), 'harness.agents.claude.path': silentCli() },
  });
  sidebar.send({ type: 'ready' });
  await until(() => (states(sidebar).at(-1)?.agents.every((a) => a.installed) ? true : undefined), 'agents detected');
  sidebar.send({ type: 'send', text: '@codex fix the parser', prefs: { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: false } });
  const s = await until(() => {
    const st = states(sidebar).at(-1);
    return st?.conversation.messages.some((m) => m.agent === 'claude' && m.status === 'streaming') ? st : undefined;
  }, 'handed over to Claude');
  const saved = await until(() => {
    const c = onDisk(s.conversation.id);
    return c?.messages.some((m) => m.agent === 'claude') ? c : undefined;
  }, 'saved when Claude started');
  const codex = saved.messages.find((m) => m.agent === 'codex')!;
  assert.equal(codex.status, 'done');
  assert.match(JSON.stringify(codex.parts), /@Claude/);
  dispose();
});

test('saving: writes land in call order', async () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-store-'));
  const context: any = { storageUri: vscode.Uri.file(root), globalStorageUri: vscode.Uri.file(root), workspaceState: vscode.memento() };
  const store = new ConversationStore(context);
  const c = chat('first');
  // The first write is held: without the queue the second would pass it, and the older copy would land last.
  const first = gate();
  let writes = 0;
  vscode.mock.fsGate = (op) => (op === 'write' && writes++ === 0 ? first.held : undefined);
  try {
    const older = store.save(c);
    c.title = 'second';
    const newer = store.save(c);
    await until(() => writes || undefined, 'first write started');
    first.open();
    await Promise.all([older, newer]);
  } finally {
    vscode.mock.fsGate = undefined;
  }
  assert.equal(JSON.parse(readFileSync(join(root, 'conversations', `${c.id}.json`), 'utf8')).title, 'second');
  assert.equal(store.list()[0].title, 'second');
});

test('saving: a chat left while its write waits does not come back as the last chat', async () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-store-'));
  const context: any = { storageUri: vscode.Uri.file(root), globalStorageUri: vscode.Uri.file(root), workspaceState: vscode.memento() };
  const store = new ConversationStore(context);
  const c = chat('left');
  const write = gate();
  let writing = false;
  vscode.mock.fsGate = (op, p) => {
    if (op !== 'write' || !p.endsWith(`${c.id}.json`)) return undefined;
    writing = true;
    return write.held;
  };
  try {
    const saving = store.save(c);
    await until(() => writing || undefined, 'write started');
    // The CEO starts a new chat while the old one is still being written.
    const cleared = store.setLast(undefined);
    write.open();
    await Promise.all([saving, cleared]);
  } finally {
    vscode.mock.fsGate = undefined;
  }
  assert.equal(context.workspaceState.get('harness.lastConversation'), undefined);
});

test('closing: deactivate() waits for the write; disposing afterwards writes nothing more', async () => {
  const x = chat('X');
  const { context, states, sidebar, onDisk, dispose } = startHost({ saved: [x], last: x.id });
  await sidebar.send({ type: 'ready' });
  const shown = await until(() => {
    const st = states(sidebar).at(-1);
    return st?.conversation.id === x.id ? st : undefined;
  }, 'X loaded');
  // The last write is held: deactivate() must still be waiting for it.
  const write = gate();
  let writes = 0;
  vscode.mock.fsGate = (op, p) => {
    if (op !== 'write' || !p.endsWith(`${x.id}.json`)) return undefined;
    writes++;
    return write.held;
  };
  let closed = false;
  const closing = Promise.resolve(deactivate()).then(() => {
    closed = true;
  });
  dispose();
  await until(() => writes || undefined, 'last write started');
  await new Promise((r) => setImmediate(r));
  assert.equal(closed, false, 'deactivate() waits while the write is held');
  write.open();
  await closing;
  assert.deepEqual(onDisk(x.id), shown.conversation, 'the chat as it was on screen');
  // Nothing more comes from dispose(): it shares the write deactivate() started.
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(writes, 1, 'one write, shared by deactivate() and dispose()');
  assert.equal(context.workspaceState.get('harness.lastConversation'), x.id);
});

test('panel memory: the webview keeps the chat id, with a flag while the chat looks empty', () => {
  assert.deepEqual(panelMemory('c1', true), { conversationId: 'c1', newChat: false });
  assert.deepEqual(panelMemory('c2', false), { conversationId: 'c2', newChat: true });
  assert.deepEqual(readPanelMemory({ draft: 'x', conversationId: 'c1', newChat: false }), { conversationId: 'c1' });
  assert.deepEqual(readPanelMemory({ draft: 'x', conversationId: 'c2', newChat: true }), { conversationId: 'c2', newChat: true });
  assert.deepEqual(readPanelMemory({ draft: 'x', newChat: true }), { newChat: true });
  assert.deepEqual(readPanelMemory({ conversationId: 42, newChat: 'yes' }), {});
  assert.deepEqual(readPanelMemory(undefined), {});
});

test('missing-chat note: it stays with its draft, through another reload, until that draft is sent or cleared', () => {
  assert.equal(chatMissingNote(false, true, 'draft'), true, 'the host says the chat is gone');
  assert.equal(chatMissingNote(true, undefined, 'draft'), true, 'kept by the view: another reload, chats switched elsewhere');
  assert.equal(chatMissingNote(true, undefined, '  '), false, 'sent (the input empties) or cleared');
  assert.equal(chatMissingNote(false, undefined, 'a new draft'), false, 'once gone, a new draft gets no note');
  assert.equal(chatMissingNote(false, true, ''), false, 'no draft, nothing to note');
});
