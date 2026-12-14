// The editor panel after a window reload: VS Code restores it through the panel serializer, and the chat it showed is
// on disk even if the reload came mid-run. `vscode` is mocked; stand-in CLIs never spend quota.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chatMissingNote, panelMemory, readPanelMemory } from '../core/restore';
import { deactivate } from '../extension';
import { trackChild } from '../core/processTracking';
import { supportsHistoryLock } from '../host/historyLock';
import { SharedHistory } from '../host/sharedHistory';
import { ConversationStore } from '../host/store';
import { fakeCli } from './helpers';
import { chat, gate, PREFS, silentCli, startHost, until } from './session-host';
import * as vscode from './vscode-mock';

// Exercise local history in a private home, never in the developer's profile.
process.env.HOME = process.env.USERPROFILE = mkdtempSync(join(tmpdir(), 'harness-home-'));
vscode.env.remoteName = undefined;
process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'harness-codex-'));

// Keep the read barriers at the user-initiated read, not the background directory scan.
const load = SharedHistory.prototype.load;
test.mock.method(SharedHistory.prototype, 'load', async function (this: SharedHistory, id: string) {
  await vscode.mock.fsGate?.('read', join(this.dir, id + '.json'));
  return load.call(this, id);
});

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
  assert.equal(context.workspaceState.get('harness.lastConversation'), x.id);
  dispose();
});

test('restore: a chat that is gone opens a blank tab and marks the panel, with no dialog', async () => {
  const x = chat('X');
  const z = chat('Z');
  const { sidebar, states, restore, dispose } = startHost({ saved: [x, z], last: x.id });
  const { panel, done } = restore({ draft: 'for a deleted chat', conversationId: 'deleted-meanwhile' });
  await done;
  await panel.webview.send({ type: 'ready' });
  const s = states(panel.webview).at(-1)!;
  assert.notEqual(s.conversation.id, x.id);
  assert.deepEqual(s.conversation.messages, []);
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
  assert.equal(after.conversation.id, s.conversation.id);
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
  assert.equal(context.workspaceState.get('harness.lastConversation'), x.id);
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
    ['stopped'],
    'no tool spins under a stopped reply, nor shows as failed',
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

test('restore: both editor panels remain open', async () => {
  const { restore, dispose } = startHost();
  const a = restore({});
  const b = restore({});
  await Promise.all([a.done, b.done]);
  assert.equal(a.panel.disposed, false);
  assert.equal(b.panel.disposed, false);
  await Promise.all([a.panel.webview.send({ type: 'ready' }), b.panel.webview.send({ type: 'ready' })]);
  assert.notEqual(a.panel.webview.posted.at(-1).state.conversation.id, b.panel.webview.posted.at(-1).state.conversation.id);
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
  const saved = await until(() => {
    const checkpoint = onDisk(id);
    return checkpoint?.messages[1] ? checkpoint : undefined;
  }, 'saved before the first token');
  assert.equal(saved.messages[0].role, 'user');
  assert.equal(saved.messages[1].agent, 'claude');
  assert.equal(saved.messages[1].status, 'streaming');

  const { panel, done } = restore({ conversationId: y.id });
  await done;
  panel.webview.send({ type: 'ready' });
  const s = await until(() => states(panel.webview).at(-1), 'panel state');
  assert.equal(s.conversation.id, y.id);
  assert.equal(s.running, false);
  await sidebar.send({ type: 'ready' });
  assert.equal(states(sidebar).at(-1)!.conversation.id, id);
  assert.equal(states(sidebar).at(-1)!.running, true);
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
  // The local path flushes immediately. Deletion must win on either side of that flush.
  vscode.mock.confirmNextWarning = true;
  await sidebar.send({ type: 'historyAction', action: 'delete', project: s.historyProject, id });
  // Past the legacy write's 300 ms delay.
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
  const context: any = { storageUri: vscode.Uri.file(root), workspaceState: vscode.memento() };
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
  const context: any = { storageUri: vscode.Uri.file(root), workspaceState: vscode.memento() };
  const store = new ConversationStore(context);
  const c = chat('left');
  const write = gate();
  let writing = false;
  vscode.mock.fsGate = (op, p) => {
    if (op !== 'write' || !p.endsWith(`${c.id}.json.tmp`)) return undefined;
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

test('shared history: a run begun during the last write retains ownership until its queue is saved', async t => {
  if (process.platform !== 'win32' && process.platform !== 'linux') return t.skip();
  const { sidebar, states, onDisk, dispose, historyDir } = startHost();
  t.after(dispose);
  await sidebar.send({ type: 'ready' });
  await until(() => states(sidebar).at(-1)?.agents.every(a => a.installed), 'agents ready');
  const write = gate();
  let waiting = false;
  const prepare = SharedHistory.prototype.prepare;
  t.mock.method(SharedHistory.prototype, 'prepare', function (this: SharedHistory, ...args: Parameters<typeof prepare>) {
    const publish = prepare.apply(this, args);
    const done = args[0].messages.at(-1)?.status === 'done' && args[0].messages.at(-1)?.role === 'agent';
    return publish && (async () => {
      if (done && !waiting) {
        waiting = true;
        await write.held;
      }
      await publish();
    });
  });
  const send = (text: string) => sidebar.send({ type: 'send', text: '@claude ' + text, prefs: PREFS });
  const first = send('first');
  await until(() => waiting, 'first reply flushing');
  const next = [send('second'), send('third')];
  try { await until(() => states(sidebar).at(-1)?.queue.length === 1, 'third send queued'); }
  finally { write.open(); }
  await Promise.all([first, ...next]);
  const id = states(sidebar).at(-1)!.conversation.id;
  assert.equal(onDisk(id)?.messages.filter(m => m.role === 'agent' && m.status === 'done').length, 3);
  assert.ok(!existsSync(join(historyDir!, id + '.active')));
});

test('closing: deactivate retries a failed shared save under the lock and waits for its release', async (t) => {
  if (process.platform !== 'win32' && process.platform !== 'linux') return t.skip();
  const { states, sidebar, onDisk, dispose, historyDir } = startHost();
  await sidebar.send({ type: 'ready' });
  await until(() => states(sidebar).at(-1)?.agents.every(a => a.installed), 'agents ready');
  const write = gate();
  let failed = true, retries = 0;
  const prepare = SharedHistory.prototype.prepare;
  t.mock.method(SharedHistory.prototype, 'prepare', function (this: SharedHistory, ...args: Parameters<typeof prepare>) {
    const publish = prepare.apply(this, args);
    return publish && (async () => {
      if (failed) throw new Error('disk full');
      retries++;
      await write.held;
      await publish();
    });
  });
  await sidebar.send({ type: 'send', text: '@claude save this', prefs: PREFS });
  await sidebar.send({ type: 'ready' });
  const shown = states(sidebar).at(-1)!;
  assert.equal(shown.saveStatus, 'failed');
  const id = shown.conversation.id;
  assert.equal(onDisk(id), undefined);
  failed = false;
  let closed = false;
  const closing = Promise.resolve(deactivate()).then(() => { closed = true; });
  dispose();
  await until(() => retries || closed, 'shutdown save or early exit');
  try {
    assert.equal(closed, false);
    assert.ok(existsSync(join(historyDir!, id + '.active')));
  } finally { write.open(); }
  await closing;
  assert.deepEqual(onDisk(id), shown.conversation);
  assert.equal(retries, 1);
  assert.ok(!existsSync(join(historyDir!, id + '.active')));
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

test('P01S20C01: drain the last save and reject late tracking and exits from a previous writer',
  { skip: !supportsHistoryLock() }, async (ctx) => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-drain-'));
    const a = new SharedHistory(dir, 'tests', () => {}, dir);
    const b = new SharedHistory(dir, 'tests', () => {}, dir);
    const page = chat('before');
    const marker = join(a.dir, page.id + '.active');
    const pids = () => JSON.parse(readFileSync(marker, 'utf8'));
    const launch = () => spawn(process.execPath, ['-e', 'process.stdin.resume()'], { windowsHide: true });
    const old = launch(), next = launch();
    const ready = gate(), save = gate(), late = gate();
    ctx.after(() => {
      old.stdin.end();
      next.stdin.end();
      a.dispose();
      b.dispose();
      rmSync(dir, { recursive: true, force: true });
    });
    await a.init();
    await b.init();
    let pending!: Promise<void>, delayed!: Promise<void>, registrations = 0;
    const writing = a.use(page, async current => {
      delayed = late.held.then(() => trackChild(next));
      pending = a.nested(current, async () => {
        await Promise.resolve();
        const listeners = old.listenerCount('exit');
        trackChild(old);
        trackChild(old);
        registrations = old.listenerCount('exit') - listeners;
        ready.open();
        await save.held;
        current.title = 'saved';
        const publish = a.prepare(current);
        assert.ok(publish, 'the previous writer must retain ownership through the final save');
        await publish();
      });
    });
    try {
      await Promise.race([ready.held, writing]);
      assert.equal(registrations, 1);
      assert.deepEqual(pids(), [process.pid, old.pid]);
      assert.equal(await b.use(page, async () => assert.fail('save still pending')), false);
    } finally {
      save.open();
      const [saved] = await Promise.all([writing, pending]);
      assert.ok(saved);
    }
    assert.ok(!existsSync(marker));
    assert.ok(await b.use(page, async latest => {
      assert.equal(latest.title, 'saved');
      late.open();
      await delayed;
      assert.deepEqual(pids(), [process.pid]);
      trackChild(next);
      old.stdin.end();
      await once(old, 'exit');
      assert.deepEqual(pids(), [process.pid, next.pid]);
      next.stdin.end();
      await once(next, 'exit');
      assert.deepEqual(pids(), [process.pid]);
    }));
    assert.ok(!existsSync(marker));
  });

test('P01S20C01: a surviving CLI or unreadable crash marker blocks takeover, recovery never replays work',
  { skip: !supportsHistoryLock() }, async (ctx) => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-survivor-'));
    const history = new SharedHistory(dir, 'tests', () => {}, dir);
    const cli = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { windowsHide: true });
    ctx.after(() => {
      cli.stdin.end();
      history.dispose();
      rmSync(dir, { recursive: true, force: true });
    });
    await history.init();
    const page = chat('only once');
    assert.ok(await history.use(page, async current => history.prepare(current)!()));
    const marker = join(history.dir, page.id + '.active');
    // Reproduce the marker left by a host that exited before its CLI.
    const host = spawn(process.execPath, ['-e', ''], { windowsHide: true });
    await once(host, 'exit');
    let starts = 0;
    const take = () => history.use(page, async latest => {
      starts++;
      assert.deepEqual(latest.messages, page.messages);
    });
    for (const record of ['[', JSON.stringify([host.pid, cli.pid])]) {
      writeFileSync(marker, record);
      assert.equal(await take(), false);
      assert.equal(readFileSync(marker, 'utf8'), record);
    }
    assert.equal(starts, 0);
    cli.stdin.end();
    await once(cli, 'exit');
    assert.ok(await take());
    assert.equal(starts, 1);
    assert.ok(!existsSync(marker));
  });
