import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acceptDraft, panelMemory, readPanelMemory } from '../core/restore';
import type { Prefs, ViewState } from '../core/types';
import { deactivate } from '../extension';
import { chat, PREFS, silentCli, startHost, until } from './session-host';
import { fakeWebview, memento, mock, window } from './vscode-mock';

process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'harness-sessions-'));
type Web = ReturnType<typeof fakeWebview>;
const latest = (web: Web) => web.posted.filter((m) => m.type === 'state').at(-1)?.state as ViewState;
async function snapshot(web: Web) {
  await web.send({ type: 'ready' });
  return latest(web);
}
async function moveSidebar(sidebar: Web, draft = '') {
  const opening = mock.commands.get('harness.openInEditor')!();
  await until(() => sidebar.posted.at(-1)?.type === 'takeDraft' || undefined, 'draft requested');
  await sidebar.send({ type: 'sidebarDraft', draft: { text: draft, attachments: draft ? ['diagram.png'] : [] } });
  await opening;
  return mock.panels.at(-1)!;
}

test('tabs: move the live sidebar with its draft, independently queue, run, stop and save', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-argv-'));
  const calls = join(dir, 'calls'), release = join(dir, 'release');
  const { sidebar, dispose, onDisk, context } = startHost({ settings: { 'harness.agents.claude.path': silentCli({ calls, release }) } });
  t.after(dispose);
  await snapshot(sidebar);
  await until(() => latest(sidebar)?.agents.every((a) => a.installed) || undefined, 'agents installed');
  const aId = latest(sidebar).conversation.id;
  const full: Prefs = { ...PREFS, autonomy: 'full' };
  const first = sidebar.send({ type: 'send', text: '@claude first', prefs: full });
  await until(() => existsSync(calls) || undefined, 'first CLI started');
  const a = await moveSidebar(sidebar, 'unsent for A');
  const aFirst = await snapshot(a.webview);
  assert.equal(aFirst.conversation.id, aId);
  assert.ok(aFirst.running);
  assert.deepEqual(aFirst.incomingDraft, { text: 'unsent for A', attachments: ['diagram.png'] });
  await a.webview.send({ type: 'draftReceived' });
  assert.notEqual((await snapshot(sidebar)).conversation.id, aId);
  assert.equal(latest(sidebar).running, false);
  await a.webview.send({ type: 'newChat' });
  const b = mock.panels.at(-1)!;
  const bId = (await snapshot(b.webview)).conversation.id;
  assert.notEqual(bId, aId);
  assert.equal(a.viewColumn, b.viewColumn);
  assert.equal(latest(b.webview).prefs.autonomy, 'full');
  const second = b.webview.send({ type: 'send', text: '@claude second', prefs: PREFS });
  const args = () => readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
  await until(() => args().length === 2 || undefined, 'both CLIs started');
  assert.ok(args()[0].includes('bypassPermissions'));
  assert.ok(args()[1].includes('dontAsk'));
  await a.webview.send({ type: 'send', text: '@claude queued for A', prefs: full });
  assert.deepEqual((await snapshot(a.webview)).queue.map(({ id, ...q }) => q), [{ text: '@claude queued for A' }], 'a plain send waits at the end, with no recipients of its own');
  assert.deepEqual((await snapshot(b.webview)).queue, []);
  await b.webview.send({ type: 'stop' });
  await second;
  assert.equal((await snapshot(b.webview)).running, false);
  assert.equal((await snapshot(a.webview)).running, true);
  assert.ok(latest(a.webview).agents.find((v) => v.id === 'claude')?.busy);
  assert.ok(!latest(b.webview).agents.some((v) => v.busy));
  a.dispose();
  await b.webview.send({ type: 'openChat', id: aId });
  const reopened = mock.panels.at(-1)!;
  assert.ok((await snapshot(reopened.webview)).running);
  assert.equal(latest(reopened.webview).conversation.id, aId);
  await b.webview.send({ type: 'focus' });
  reopened.dispose();
  writeFileSync(release, '');
  await first;
  await until(() => onDisk(aId)?.messages.filter((m) => m.role === 'agent' && m.status === 'done').length === 2 || undefined, 'closed tab finishes queue');
  await deactivate();
  assert.ok(onDisk(bId)?.messages.some((m) => m.role === 'agent' && m.status === 'stopped'));
  assert.deepEqual(new Set(context.workspaceState.get('harness.conversations').map((c: { id: string }) => c.id)), new Set([aId, bId]));
  assert.equal(context.workspaceState.get('harness.lastConversation'), undefined);
});

test('tabs: both concurrent answers and their histories stay in their own conversations', async (t) => {
  const { sidebar, dispose, onDisk, context } = startHost();
  t.after(dispose);
  await snapshot(sidebar);
  await until(() => latest(sidebar)?.agents.every((a) => a.installed) || undefined, 'agents installed');
  const a = await moveSidebar(sidebar);
  await a.webview.send({ type: 'newChat' });
  const b = mock.panels.at(-1)!;
  const idA = (await snapshot(a.webview)).conversation.id;
  const idB = (await snapshot(b.webview)).conversation.id;
  await Promise.all([
    a.webview.send({ type: 'send', text: '@claude first tab', prefs: PREFS }),
    b.webview.send({ type: 'send', text: '@codex second tab', prefs: PREFS }),
  ]);
  await deactivate();
  for (const [id, agent, label] of [[idA, 'claude', 'first tab'], [idB, 'codex', 'second tab']]) {
    const messages = onDisk(id)!.messages;
    assert.deepEqual(messages.filter((m) => m.role === 'user').map((m) => m.parts[0]), [{ type: 'text', text: '@' + agent + ' ' + label }]);
    const replies = messages.filter((m) => m.role === 'agent');
    assert.deepEqual(replies.map((m) => [m.agent, m.status]), [[agent, 'done']]);
    assert.ok(replies[0].parts.some((p) => p.type === 'text' && p.text.length));
  }
  assert.deepEqual(new Set(context.workspaceState.get('harness.conversations').map((e: { id: string }) => e.id)), new Set([idA, idB]));
});

test('tabs: focus, commands, history ownership, deletion and new-tab defaults', async (t) => {
  const x = chat('X'), y = chat('Y'), z = chat('Z');
  const { sidebar, dispose, context } = startHost({ saved: [x, y, z], last: x.id });
  t.after(dispose);
  await snapshot(sidebar);
  await until(() => latest(sidebar)?.conversation.id === x.id || undefined, 'sidebar loaded X');
  const a = await moveSidebar(sidebar);
  await snapshot(a.webview);
  await a.webview.send({ type: 'prefs', prefs: PREFS });
  await mock.commands.get('harness.newChat')!();
  const b = mock.panels.at(-1)!;
  assert.equal((await snapshot(b.webview)).prefs.autonomy, 'readonly');
  await b.webview.send({ type: 'openChat', id: x.id });
  assert.equal(a.reveals, 1);
  const n = mock.panels.length;
  await b.webview.send({ type: 'openChat', id: y.id });
  assert.equal((await snapshot(b.webview)).conversation.id, y.id);
  assert.equal(mock.panels.length, n);
  await b.webview.send({ type: 'openChat', id: z.id });
  const c = mock.panels.at(-1)!;
  assert.equal((await snapshot(c.webview)).conversation.id, z.id);
  assert.equal((await snapshot(b.webview)).conversation.id, y.id);
  await c.webview.send({ type: 'deleteChat', id: y.id });
  assert.equal((await snapshot(b.webview)).conversation.messages.length, 0);
  assert.equal((await snapshot(c.webview)).conversation.id, z.id);
  const sidebarId = (await snapshot(sidebar)).conversation.id;
  await c.webview.send({ type: 'openChat', id: sidebarId });
  assert.ok(mock.executed.includes('harness.chat.focus'));
  await sidebar.send({ type: 'focus' });
  const count = mock.panels.length;
  await mock.commands.get('harness.newChat')!();
  assert.notEqual((await snapshot(sidebar)).conversation.id, sidebarId);
  await c.webview.send({ type: 'focus' });
  await mock.commands.get('harness.sidebar.newChat')!();
  assert.equal(mock.panels.length, count);
  assert.equal((await snapshot(c.webview)).conversation.id, z.id);
  const emptyId = latest(b.webview).conversation.id;
  b.dispose();
  assert.ok(!context.workspaceState.get('harness.conversations').some((e: { id: string }) => e.id === emptyId));
});

test('tabs: restore each preference, give up only untouched startup history and persist sidebar migration', async () => {
  const x = chat('X'), y = chat('Y');
  const globalState = memento(), workspaceState = memento();
  const full: Prefs = { ...PREFS, autonomy: 'full' };
  await globalState.update('harness.prefs', PREFS);
  let host = startHost({ saved: [x, y], last: x.id, globalState, workspaceState });
  const a = host.restore(panelMemory(x.id, true, PREFS));
  const b = host.restore(panelMemory(y.id, true, PREFS));
  await Promise.all([a.done, b.done]);
  assert.equal((await snapshot(a.panel.webview)).conversation.id, x.id);
  assert.equal((await snapshot(b.panel.webview)).conversation.id, y.id);
  assert.notEqual((await snapshot(host.sidebar)).conversation.id, x.id);
  await a.panel.webview.send({ type: 'prefs', prefs: full });
  await deactivate();
  host.dispose();
  host = startHost({ saved: [x, y], last: x.id, globalState, workspaceState });
  try {
    await host.sidebar.send({ type: 'openChat', id: x.id });
    const late = host.restore(panelMemory(x.id, true, full));
    const other = host.restore(panelMemory(y.id, true, PREFS));
    await Promise.all([late.done, other.done]);
    assert.equal((await snapshot(host.sidebar)).conversation.id, x.id);
    assert.equal(latest(host.sidebar).prefs.autonomy, 'readonly');
    const blank = await snapshot(late.panel.webview);
    assert.equal(blank.prefs.autonomy, 'full');
    assert.deepEqual(blank.conversation.messages, []);
    assert.equal(blank.chatMissing, undefined);
    assert.equal((await snapshot(other.panel.webview)).prefs.autonomy, 'readonly');
    assert.deepEqual(readPanelMemory(panelMemory(x.id, true, full)).prefs, full);
    assert.equal(readPanelMemory({ prefs: { ...full, autonomy: 'mystery' } }).prefs, undefined);
    assert.equal(acceptDraft('already typed', 'incoming'), 'already typed');
    assert.equal(acceptDraft('', 'incoming'), 'incoming');
  } finally { await deactivate(); host.dispose(); }
});

test('tabs: the editor title action opens a fresh chat in the active group for team and non-team tabs', async (t) => {
  const { sidebar, dispose } = startHost();
  t.after(dispose);
  await snapshot(sidebar);
  const a = await moveSidebar(sidebar);
  await snapshot(a.webview);
  a.setActive(true);
  await sidebar.send({ type: 'focus' });
  const sidebarId = (await snapshot(sidebar)).conversation.id;
  const count = mock.panels.length;
  await mock.commands.get('harness.newTab')!();
  assert.equal(mock.panels.length, count + 1);
  const b = mock.panels.at(-1)!;
  assert.equal(b.viewColumn, a.viewColumn);
  assert.notEqual((await snapshot(b.webview)).conversation.id, latest(a.webview).conversation.id);
  assert.equal((await snapshot(sidebar)).conversation.id, sidebarId, 'the sidebar keeps its chat');
  b.setActive(false);
  window.tabGroups.activeTabGroup.viewColumn = 1;
  assert.notEqual(b.viewColumn, 1, 'a different group now has a non-team editor');
  await mock.commands.get('harness.newTab')!();
  const c = mock.panels.at(-1)!;
  const state = await snapshot(c.webview);
  assert.equal(c.viewColumn, 1);
  assert.equal(mock.panels.length, count + 2);
  assert.notEqual(state.conversation.id, latest(b.webview).conversation.id);
  assert.deepEqual(state.conversation.messages, []);
  assert.equal((await snapshot(sidebar)).conversation.id, sidebarId);
});

test('tabs: a name given to a tab stays with its chat, through the focus moving, a reload and the first message (P01S01C04)', async () => {
  const x = chat('X'), y = chat('Y'), old = chat('Old');
  const globalState = memento(), workspaceState = memento();
  let host = startHost({ saved: [x, y, old], last: x.id, globalState, workspaceState });
  const ask = window.showInputBox;
  try {
    const a = host.restore(panelMemory(x.id, true, PREFS));
    const b = host.restore(panelMemory(y.id, true, PREFS));
    await Promise.all([a.done, b.done]);
    await snapshot(a.panel.webview);
    await snapshot(b.panel.webview);
    // The box remembers the chat of the tab it was opened on: moving to B while typing still names A.
    a.panel.setActive(true);
    (window as any).showInputBox = async () => {
      a.panel.setActive(false);
      b.panel.setActive(true);
      await b.panel.webview.send({ type: 'focus' });
      return '  驗證報表  ';
    };
    await mock.commands.get('harness.renameTab')!();
    (window as any).showInputBox = ask;
    assert.equal(a.panel.title, '驗證報表');
    assert.equal(b.panel.title, 'AI Team');
    assert.equal(latest(a.panel.webview).conversation.name, '驗證報表');
    assert.equal(host.onDisk(x.id)?.name, '驗證報表');
    const entry = workspaceState.get<{ id: string; title: string; name?: string }[]>('harness.conversations')!.find((e) => e.id === x.id);
    assert.deepEqual([entry?.name, entry?.title], ['驗證報表', 'X'], 'the window lists the name; the first message title stays for the phone');
    // Cancelling, or leaving only spaces, keeps B's name.
    for (const answer of [undefined, '   ']) {
      mock.inputBox = answer;
      await mock.commands.get('harness.renameTab')!();
    }
    assert.equal(b.panel.title, 'AI Team');
    assert.equal(latest(b.panel.webview).conversation.name, undefined);
    // A new tab named before its first message is saved with no messages; an unnamed new tab still isn't.
    await mock.commands.get('harness.newChat')!();
    const c = mock.panels.at(-1)!;
    const blankId = (await snapshot(c.webview)).conversation.id;
    await mock.commands.get('harness.newChat')!();
    const unnamedId = (await snapshot(mock.panels.at(-1)!.webview)).conversation.id;
    // Restored panels aren't in the mock's list, so B is put in the background by hand.
    b.panel.setActive(false);
    c.setActive(true);
    mock.inputBox = '草稿頁';
    await mock.commands.get('harness.renameTab')!();
    assert.deepEqual([host.onDisk(blankId)?.name, host.onDisk(blankId)?.messages], ['草稿頁', []]);
    assert.equal(host.onDisk(unnamedId), undefined);
    const saved = [host.onDisk(x.id)!, y, old, host.onDisk(blankId)!];
    await deactivate();
    host.dispose();

    // A stand-in Claude that answers at once (a node script, so this runs on Windows too).
    const dir = mkdtempSync(join(tmpdir(), 'harness-named-'));
    const release = join(dir, 'release');
    writeFileSync(release, '');
    const claude = silentCli({ calls: join(dir, 'calls'), release });
    host = startHost({ saved, last: x.id, globalState, workspaceState, settings: { 'harness.agents.claude.path': claude } });
    const a2 = host.restore(panelMemory(x.id, true, PREFS));
    const c2 = host.restore(panelMemory(blankId, false, PREFS));
    const o2 = host.restore(panelMemory(old.id, true, PREFS));
    await Promise.all([a2.done, c2.done, o2.done]);
    assert.equal((await snapshot(a2.panel.webview)).conversation.name, '驗證報表');
    assert.equal(a2.panel.title, '驗證報表');
    const blank = await snapshot(c2.panel.webview);
    assert.deepEqual([blank.conversation.id, blank.conversation.name, blank.chatMissing], [blankId, '草稿頁', undefined]);
    assert.equal(c2.panel.title, '草稿頁');
    // A chat saved before names existed keeps the title of its first message.
    assert.deepEqual([(await snapshot(o2.panel.webview)).conversation.name, o2.panel.title], [undefined, 'AI Team']);
    // The first message titles the chat as before, but the tab keeps the user's name.
    await until(() => latest(c2.panel.webview)?.agents.find((g) => g.id === 'claude')?.installed || undefined, 'Claude detected');
    await c2.panel.webview.send({ type: 'send', text: '@claude first question', prefs: PREFS });
    const answered = await until(() => {
      const s = latest(c2.panel.webview);
      return s?.conversation.messages.some((m) => m.agent === 'claude' && m.status === 'done') && !s.running ? s : undefined;
    }, 'first answer');
    assert.deepEqual([answered.conversation.name, c2.panel.title], ['草稿頁', '草稿頁']);
    assert.notEqual(answered.conversation.title, '草稿頁');
  } finally {
    (window as any).showInputBox = ask;
    mock.inputBox = undefined;
    await deactivate();
    host.dispose();
  }
});

test('tabs: "Move Tab to New Window" hands the tab in front to VS Code\'s own command (P01S01C04)', async (t) => {
  const { sidebar, dispose } = startHost({ saved: [chat('X')] });
  t.after(dispose);
  await snapshot(sidebar);
  await mock.commands.get('harness.moveTabToNewWindow')!();
  assert.ok(!mock.executed.includes('workbench.action.moveEditorToNewWindow'), 'no team tab in front: nothing moves');
  const tab = await moveSidebar(sidebar);
  tab.setActive(false);
  const reveals = tab.reveals;
  tab.setActive(true);
  await mock.commands.get('harness.moveTabToNewWindow')!();
  assert.equal(tab.reveals, reveals + 1, 'brought to the front first, so VS Code moves this tab');
  assert.equal(mock.executed.at(-1), 'workbench.action.moveEditorToNewWindow');
});

test('tabs: a named blank chat reopens from the side bar after a reload; a name typed while its tab moved on still lands (P01S01C04)', async () => {
  const x = chat('X'), y = chat('Y');
  const globalState = memento(), workspaceState = memento();
  let host = startHost({ saved: [x, y], last: x.id, globalState, workspaceState });
  const ask = window.showInputBox;
  try {
    await snapshot(host.sidebar);
    await moveSidebar(host.sidebar);
    await mock.commands.get('harness.newChat')!();
    const b = mock.panels.at(-1)!;
    const blankId = (await snapshot(b.webview)).conversation.id;
    // While the box is open, the blank tab is replaced by Y (as a pick from the history does): the name still goes to
    // the blank chat it was typed for, and Y keeps no name.
    (window as any).showInputBox = async () => {
      await b.webview.send({ type: 'openChat', id: y.id });
      return '草稿頁';
    };
    await mock.commands.get('harness.renameTab')!();
    assert.deepEqual([host.onDisk(blankId)?.name, host.onDisk(blankId)?.messages], ['草稿頁', []]);
    const shown = await snapshot(b.webview);
    assert.deepEqual([shown.conversation.id, shown.conversation.name, b.title], [y.id, undefined, 'AI Team']);
    // A chat deleted while its box is open stays deleted.
    (window as any).showInputBox = async () => {
      await b.webview.send({ type: 'deleteChat', id: y.id });
      return 'too late';
    };
    await mock.commands.get('harness.renameTab')!();
    (window as any).showInputBox = ask;
    assert.equal(host.onDisk(y.id), undefined);
    assert.ok(!workspaceState.get<{ id: string }[]>('harness.conversations')!.some((e) => e.id === y.id));
    // Opened in the side bar from the history, the named blank chat is the one the window comes back to.
    await host.sidebar.send({ type: 'openChat', id: blankId });
    assert.equal((await snapshot(host.sidebar)).conversation.name, '草稿頁');
    const saved = [host.onDisk(blankId)!, x];
    await deactivate();
    host.dispose();
    assert.equal(workspaceState.get('harness.lastConversation'), blankId);
    host = startHost({ saved, globalState, workspaceState });
    await host.sidebar.send({ type: 'ready' });
    const back = await until(() => (latest(host.sidebar)?.conversation.id === blankId ? latest(host.sidebar) : undefined), 'the named blank chat comes back');
    assert.equal(back.conversation.name, '草稿頁');
  } finally {
    (window as any).showInputBox = ask;
    await deactivate();
    host.dispose();
  }
});
