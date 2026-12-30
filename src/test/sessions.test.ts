import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acceptDraft, panelMemory, readPanelMemory } from '../core/restore';
import { messageRows } from '../core/messageOrder';
import { messageText, tabStatus, type AgentId, type ChatMessage, type Prefs, type ViewState } from '../core/types';
import { t as strings } from '../i18n';
import { deactivate } from '../extension';
import { chat, PREFS, silentCli, startHost, until } from './session-host';
import { env, fakeWebview, memento, mock, window } from './vscode-mock';

// Exercise local history in a private home, never in the developer's profile.
process.env.HOME = process.env.USERPROFILE = mkdtempSync(join(tmpdir(), 'harness-home-'));
env.remoteName = undefined;
process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'harness-sessions-'));
type Web = ReturnType<typeof fakeWebview>;
const latest = (web: Web) => web.posted.filter((m) => m.type === 'state').at(-1)?.state as ViewState;
async function snapshot(web: Web) {
  await web.send({ type: 'ready' });
  return latest(web);
}
/** A tab's title without the number, which depends on which chat was saved or opened first. */
const named = (panel: { title?: string }) => panel.title?.replace(/^#\d+ /, '');
/** What a tab's icon shows, and its color in a light and in a dark theme. */
const icon = (panel: { iconPath?: unknown }) => {
  const { light, dark } = panel.iconPath as Record<'light' | 'dark', { fsPath: string }>;
  const [a, b] = [light, dark].map((uri) => Buffer.from(uri.fsPath.split('base64,')[1], 'base64').toString());
  const [shown, other] = [a, b].map((svg) => / id="(\w+)"/.exec(svg)?.[1]);
  assert.equal(shown, other, 'both themes show the same status');
  return [shown, ...[a, b].map((svg) => / stroke="(#\w+)"/.exec(svg)?.[1])];
};
async function moveSidebar(sidebar: Web, draft = '') {
  const before = sidebar.posted.length;
  const opening = mock.commands.get('harness.openInEditor')!();
  // A state update can follow this move's draft request before the next poll.
  await until(() => sidebar.posted.slice(before).some((m) => m.type === 'takeDraft') || undefined, 'draft requested');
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
  await sidebar.send({ type: 'prefs', prefs: full });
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
  assert.deepEqual((await snapshot(a.webview)).queue.map(({ id, ...q }) => q), [{ text: '@claude queued for A', recipients: ['claude'] }], 'show explicit mentions without dispatching the queued message');
  assert.deepEqual((await snapshot(b.webview)).queue, []);
  await b.webview.send({ type: 'send', text: '@all queued for B', prefs: PREFS });
  assert.equal((await snapshot(b.webview)).queue[0]?.recipients, 'all', 'show a team mention while it is waiting');
  await b.webview.send({ type: 'stop' });
  await second;
  assert.equal((await snapshot(b.webview)).running, false);
  assert.equal((await snapshot(a.webview)).running, true);
  assert.ok(latest(a.webview).agents.find((v) => v.id === 'claude')?.busy);
  assert.ok(!latest(b.webview).agents.some((v) => v.busy));
  // Closing A stops its run and drops its queue (P01S01C03); its chat reopens from the history as it was left.
  a.dispose();
  await first;
  await until(() => onDisk(aId)?.messages.some((m) => m.role === 'agent' && m.status === 'stopped') || undefined, 'closed tab stopped and saved');
  await b.webview.send({ type: 'openChat', id: aId });
  const back = await snapshot(mock.panels.at(-1)!.webview);
  assert.deepEqual([back.conversation.id, back.running, back.queue], [aId, false, []]);
  assert.equal(args().length, 2, 'nothing reran');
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
  const project = (await snapshot(c.webview)).historyProject;
  const manage = (action: string) => c.webview.send({ type: 'historyAction', action, project, id: y.id });
  const input = window.showInputBox;
  window.showInputBox = async () => { await c.webview.send({ type: 'focus' }); return '  Across tabs  '; };
  try { await manage('rename'); } finally { window.showInputBox = input; }
  assert.equal((await snapshot(b.webview)).conversation.name, 'Across tabs');
  assert.ok(named(b)?.startsWith('Across tabs'));
  assert.equal((await snapshot(c.webview)).history.find(row => row.id === y.id)?.name, 'Across tabs');
  await manage('delete');
  assert.equal((await snapshot(b.webview)).conversation.id, y.id);
  assert.ok(mock.warnings.at(-1)?.includes('Across tabs'));
  mock.confirmNextWarning = true;
  await manage('delete');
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
  // A click on a file in the chat that hasn't the focus yet: next to that chat, not over it.
  writeFileSync(join(mock.workspaceDir, 'clicked.md'), '');
  await b.webview.send({ type: 'openFile', path: 'clicked.md' });
  await until(() => mock.opened.at(-1)?.path.endsWith('clicked.md') || undefined, 'opened');
  assert.equal(mock.opened.at(-1)!.viewColumn, b.viewColumn + 1);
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
    assert.equal(named(a.panel), '驗證報表');
    assert.equal(named(b.panel), 'Y', 'an unnamed chat shows its first message (P01S01C03)');
    assert.equal(latest(a.panel.webview).conversation.name, '驗證報表');
    assert.equal(host.onDisk(x.id)?.name, '驗證報表');
    const entry = workspaceState.get<{ id: string; title: string; name?: string }[]>('harness.conversations')!.find((e) => e.id === x.id);
    assert.deepEqual([entry?.name, entry?.title], ['驗證報表', 'X'], 'the window lists the name; the first message title stays for the phone');
    // Cancelling, or leaving only spaces, keeps B's name.
    for (const answer of [undefined, '   ']) {
      mock.inputBox = answer;
      await mock.commands.get('harness.renameTab')!();
    }
    assert.equal(named(b.panel), 'Y');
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
    assert.equal(named(a2.panel), '驗證報表');
    const blank = await snapshot(c2.panel.webview);
    assert.deepEqual([blank.conversation.id, blank.conversation.name, blank.chatMissing], [blankId, '草稿頁', undefined]);
    assert.equal(named(c2.panel), '草稿頁');
    // A chat saved before names existed keeps the title of its first message.
    assert.deepEqual([(await snapshot(o2.panel.webview)).conversation.name, named(o2.panel)], [undefined, 'Old']);
    // The first message titles the chat as before, but the tab keeps the user's name.
    await until(() => latest(c2.panel.webview)?.agents.find((g) => g.id === 'claude')?.installed || undefined, 'Claude detected');
    await c2.panel.webview.send({ type: 'send', text: '@claude first question', prefs: PREFS });
    const answered = await until(() => {
      const s = latest(c2.panel.webview);
      return s?.conversation.messages.some((m) => m.agent === 'claude' && m.status === 'done') && !s.running ? s : undefined;
    }, 'first answer');
    assert.deepEqual([answered.conversation.name, named(c2.panel), icon(c2.panel)[0]], ['草稿頁', '草稿頁', 'done']);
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
    assert.deepEqual([shown.conversation.id, shown.conversation.name, named(b)], [y.id, undefined, 'Y']);
    // A chat deleted while its box is open stays deleted.
    (window as any).showInputBox = async () => {
      mock.confirmNextWarning = true;
      await b.webview.send({ type: 'historyAction', action: 'delete', project: (await snapshot(b.webview)).historyProject, id: y.id });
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

test('tabs: an accepted steer keeps the original work in the title until the next question', () => {
  const [ask] = chat('Q').messages;
  const work: ChatMessage = { ...ask, id: 'work', role: 'agent', agent: 'codex', replyTo: ask.id };
  const steer: ChatMessage = { ...ask, id: 's', steered: ['codex'] };
  const status = (...messages: ChatMessage[]) => tabStatus({ messages: [ask, ...messages] }, false);

  assert.deepEqual(
    [
      status(work, steer),
      status({ ...work, status: 'stopped' }, steer),
      status({ ...work, status: 'stopped', interrupted: true }, steer),
      status({ ...work, status: 'error' }, steer, { ...steer, id: 's2' }),
      status({ ...work, agent: 'claude', kind: 'report', teamStatus: { status: 'continue', reason: '' } }, { ...steer, steered: ['claude'] }),
    ],
    ['done', 'stopped', 'interrupted', 'error', 'waiting'],
  );
  const aside = { ...ask, id: 'aside' };
  const reply = { ...work, id: 'reply', agent: 'claude' as const, side: true, replyTo: aside.id };
  assert.equal(status({ ...work, status: 'error' }, aside, reply, steer), 'error', 'an intervening side answer cannot hide the failed work');
  const next = { ...ask, id: 'next' };
  assert.equal(status(work, steer, next), undefined, 'a new question has no answer yet');
  assert.equal(status({ ...work, status: 'error' }, steer, next, { ...work, id: 'new', replyTo: next.id }), 'done');
});

test('tabs: a title tells the task and how its latest work ended; a second tab changing files is not told of the first; closing a tab stops its work and what would follow, and it reopens as it was (P01S01C03)', async (t) => {
  // The state alone: how the work since the CEO's last message ended as a whole.
  const q = chat('Q');
  const ask = q.messages[0];
  let n = 0;
  const answer = (agent: AgentId, status: ChatMessage['status'], more: Partial<ChatMessage> = {}): ChatMessage => ({ id: `m${n++}`, role: 'agent', agent, parts: [], status, replyTo: ask.id, createdAt: 0, ...more });
  const after = (...answers: ChatMessage[]) => ({ ...q, messages: [ask, ...answers] });
  const report = (status: 'continue' | 'done') => answer('claude', 'done', { kind: 'report', teamStatus: { status, reason: '' } });
  assert.deepEqual(
    [
      after(),
      after(answer('claude', 'done')),
      // The tab closed with one member still at work, whichever answered first.
      after(answer('codex', 'done'), answer('claude', 'stopped')),
      after(answer('claude', 'stopped'), answer('codex', 'done')),
      after(answer('claude', 'stopped', { interrupted: true }), answer('codex', 'done')),
      after(answer('claude', 'error'), answer('codex', 'done')),
      // Done over: a rerun, a colleague taking over when the quota ran out.
      after(answer('claude', 'stopped'), answer('claude', 'done')),
      after(answer('claude', 'error', { outOfQuota: true }), answer('codex', 'done')),
      after(report('continue')),
      after(report('done')),
      // A stop before the CEO's latest message is over.
      { ...q, messages: [ask, answer('claude', 'stopped'), { ...ask, id: 'next' }, answer('claude', 'done', { replyTo: 'next' })] },
    ].map((c) => tabStatus(c, false)),
    [undefined, 'done', 'stopped', 'stopped', 'interrupted', 'error', 'done', 'done', 'waiting', 'done', 'done'],
  );
  assert.equal(tabStatus(q, true), 'running');

  const dir = mkdtempSync(join(tmpdir(), 'harness-tabstat-'));
  const calls = join(dir, 'calls'), release = join(dir, 'release');
  // Claude writes its answer at once and ends on the release; Codex and Gemini answer at once.
  const { sidebar, dispose, onDisk } = startHost({ settings: { 'harness.agents.claude.path': silentCli({ calls, release, early: true }) } });
  t.after(dispose);
  await snapshot(sidebar);
  await until(() => latest(sidebar)?.agents.every((a) => a.installed) || undefined, 'agents installed');
  const a = await moveSidebar(sidebar);
  await snapshot(a.webview);
  assert.deepEqual([a.title, icon(a)], ['AI Team', ['none', '#6B6B6B', '#A6A6A6']], 'a new chat keeps the usual title and has no number yet');
  const started = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0);
  const notices = (web: Web) => latest(web).conversation.messages.filter((m) => m.kind === 'notice');
  // Claude at work on `ask`, its first words in: found by the question, so a state from before can't pass for it.
  const claudeAt = (web: Web, ask: string) => {
    const msgs = latest(web)?.conversation.messages ?? [];
    const q = msgs.find((m) => m.role === 'user' && messageText(m) === ask);
    return q && msgs.find((m) => m.agent === 'claude' && m.replyTo === q.id && m.status === 'streaming' && messageText(m).includes('0.1.0'));
  };
  const full = { ...PREFS, autonomy: 'full' } as const;
  const aRun = a.webview.send({ type: 'send', text: '@claude fix the login bug in the auth module', prefs: full });
  await until(() => claudeAt(a.webview, '@claude fix the login bug in the auth module'), 'A wrote its first words');
  await snapshot(a.webview);
  // Running is the icon's to say, and whom it was sent to says nothing about the chat (P01S34 D4).
  await until(() => a.title?.startsWith('#1 ') || undefined, 'numbered once saved');
  assert.deepEqual([a.title, icon(a)], ['#1 fix the login bug in th…', ['running', '#3D6CB0', '#7FA6DC']]);
  const drawn = a.iconPath;

  // B, while A changes files: a brainstorm, a rerun with full access and a message with write access go on unremarked.
  await mock.commands.get('harness.newChat')!();
  const b = mock.panels.at(-1)!;
  await snapshot(b.webview);
  const ideas = b.webview.send({ type: 'send', text: '@codex @gemini ideas', prefs: { ...full, mode: 'brainstorm' } });
  await until(() => latest(b.webview)?.conversation.messages.some((m) => m.kind === 'synthesis') || undefined, 'B synthesis');
  await b.webview.send({ type: 'stop' });
  await ideas;
  const look = b.webview.send({ type: 'send', text: '@claude look around', prefs: PREFS });
  const looked = await until(() => claudeAt(b.webview, '@claude look around'), 'B reading');
  await b.webview.send({ type: 'stop' });
  await look;
  await snapshot(b.webview);
  assert.deepEqual(notices(b.webview), []);
  await b.webview.send({ type: 'prefs', prefs: full });
  const redo = b.webview.send({ type: 'rerun', id: looked.id, stronger: false });
  await until(() => (claudeAt(b.webview, '@claude look around')?.id ?? looked.id) !== looked.id || undefined, 'B rerun at work');
  await b.webview.send({ type: 'stop' });
  await redo;
  const tidy = b.webview.send({ type: 'send', text: '@claude tidy the docs', prefs: { ...PREFS, autonomy: 'auto' } });
  await until(() => claudeAt(b.webview, '@claude tidy the docs'), 'B writing');
  await snapshot(b.webview);
  assert.deepEqual(notices(b.webview), [], 'the title shows which tab is running: no notice about it');
  assert.deepEqual(notices(a.webview), []);
  assert.equal(a.iconPath, drawn, 'set once while it shows the same');
  assert.deepEqual([b.title, icon(b)], ['#2 ideas', ['running', '#4B7F3C', '#86B37A']], 'a tab is named by its first message');

  // Closing A stops it and saves what it had written; B works on. Reopened, A is as it was left and nothing reruns.
  const aId = latest(a.webview).conversation.id;
  a.dispose();
  await aRun;
  await until(() => onDisk(aId)?.messages.some((m) => m.role === 'agent' && m.status === 'stopped') || undefined, 'A stopped and saved');
  assert.ok((await snapshot(b.webview)).running, 'B works on');
  // A blank tab closed is nothing to reopen.
  await mock.commands.get('harness.newChat')!();
  mock.panels.at(-1)!.dispose();
  b.setActive(true);
  await mock.commands.get('harness.reopenClosedTab')!();
  const reopened = mock.panels.at(-1)!;
  const back = await snapshot(reopened.webview);
  const kept = back.conversation.messages.find((m) => m.agent === 'claude')!;
  assert.deepEqual([back.conversation.id, back.running, kept.status, messageText(kept), reopened.title, icon(reopened)], [aId, false, 'stopped', '0.1.0', '#1 fix the login bug in th… · Stopped', ['stopped', '#3D6CB0', '#7FA6DC']]);
  await mock.commands.get('harness.reopenClosedTab')!();
  assert.deepEqual(mock.infos.splice(0), [strings().host.nothingToReopen]);

  // Closing C mid-brainstorm, two answers in and Claude at work: Claude stops and no member starts after (no synthesis).
  await mock.commands.get('harness.newChat')!();
  const c = mock.panels.at(-1)!;
  await snapshot(c.webview);
  const round = c.webview.send({ type: 'send', text: 'ideas for the release', prefs: { ...PREFS, mode: 'brainstorm' } });
  await until(() => {
    const m = latest(c.webview)?.conversation.messages ?? [];
    return (m.filter((x) => x.kind === 'brainstorm' && x.status === 'done').length === 2 && claudeAt(c.webview, 'ideas for the release')) || undefined;
  }, 'two answers in, Claude at work');
  const cId = latest(c.webview).conversation.id;
  const runs = started();
  c.dispose();
  await round;
  const cSaved = await until(() => onDisk(cId)?.messages.some((m) => m.agent === 'claude' && m.status === 'stopped') ? onDisk(cId) : undefined, 'C stopped and saved');
  assert.deepEqual([cSaved.messages.filter((m) => m.role === 'agent').length, cSaved.messages.some((m) => m.kind === 'synthesis'), started()], [3, false, runs], 'no member starts after the tab closed');

  writeFileSync(release, '');
  await tidy;
  await snapshot(b.webview);
  assert.deepEqual([b.title, icon(b)[0]], ['#2 ideas', 'done']);
  assert.equal(started(), runs, 'nothing reran');
});

test('tabs: numbers and work names tell chats apart, in the tab, the header and the history (P01S34)', { skip: process.platform === 'darwin' }, async (t) => {
  const [x, y, z] = [chat('X'), chat('Fix the exported report'), chat('Z')];
  y.work = { name: '報表匯出', round: 1 };
  const { sidebar, dispose, historyDir } = startHost({ saved: [x, y, z], last: x.id });
  t.after(dispose);
  const project = (await snapshot(sidebar)).historyProject!;
  const numbers = () => Object.fromEntries((latest(sidebar)?.history ?? []).map((row) => [row.id, row.number]));
  await until(() => latest(sidebar)?.number === 1 || undefined, 'the chat on screen is numbered');
  // Tidying up the history doesn't open a chat, so it takes no number.
  await sidebar.send({ type: 'historyAction', id: z.id, project, action: 'archive' });
  await until(() => latest(sidebar).history.find((row) => row.id === z.id)?.archived, 'Z archived');
  await mock.commands.get('harness.newTab')!();
  const tab = mock.panels.at(-1)!;
  assert.deepEqual([tab.title, icon(tab)], ['AI Team', ['none', '#6B6B6B', '#A6A6A6']]);
  await tab.webview.send({ type: 'openChat', id: y.id });
  const opened = await until(() => mock.panels.find((p) => p.title === '#2 報表匯出'), 'Y in a tab');
  assert.deepEqual(icon(opened), ['none', '#4B7F3C', '#86B37A'], 'nobody answered in it yet');
  await until(() => numbers()[y.id] === 2 || undefined, 'the list has its number');
  assert.deepEqual([numbers()[x.id], numbers()[z.id]], [1, undefined]);
  const row = latest(sidebar).history.find((r) => r.id === y.id)!;
  assert.deepEqual([row.work, row.title, row.name], ['報表匯出', 'Fix the exported report', undefined]);

  // Neither copy can be read: chats go on without new numbers, and the panel says so once.
  const book = join(historyDir!, 'collab', 'v1');
  for (const copy of ['numbers.json', 'numbers.bak.json']) writeFileSync(join(book, copy), '{');
  await sidebar.send({ type: 'openChat', id: z.id });
  await until(() => (latest(sidebar)?.conversation.id === z.id && latest(sidebar).numbersBroken) || undefined, 'told about the numbers');
  assert.equal(latest(sidebar).number, undefined);
  assert.equal(opened.title, '#2 報表匯出', 'a number already shown stays');
  assert.equal(readFileSync(join(book, 'numbers.json'), 'utf8'), '{');
});

test('tabs: without a shared history a chat has its name and status, and no number (P01S34 D1)', async (t) => {
  const saved = chat('A first message nobody named, too long for a tab');
  env.remoteName = 'ssh-remote';
  const host = startHost({ saved: [saved] });
  t.after(() => { env.remoteName = undefined; host.dispose(); });
  const { panel, done } = host.restore(panelMemory(saved.id, true, PREFS));
  await done;
  const state = await snapshot(panel.webview);
  await until(() => panel.title === 'A first message nobody…' || undefined, `title: ${panel.title}`);
  assert.deepEqual([state.number, state.numbersBroken, icon(panel)[1]], [undefined, undefined, '#6B6B6B']);
});

test('sidebar: new chat and history switch leave the live chat, queued sends and permissions together', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-hidden-'));
  const calls = join(dir, 'calls'), release = join(dir, 'release');
  const y = chat('another chat');
  const { sidebar, dispose, onDisk, context } = startHost({ saved: [y], settings: { 'harness.agents.claude.path': silentCli({ calls, release }) } });
  t.after(dispose);
  await snapshot(sidebar);
  await until(() => latest(sidebar)?.agents.find((a) => a.id === 'claude' && a.installed), 'Claude ready');
  const id = latest(sidebar).conversation.id;
  const prefs: Prefs = { ...PREFS, autonomy: 'full' };
  const first = sidebar.send({ type: 'send', text: '@claude first', prefs });
  await until(() => existsSync(calls) && onDisk(id), 'first started');
  await sidebar.send({ type: 'send', text: '@claude queued', prefs });
  await sidebar.send({ type: 'newChat' });
  assert.equal((await snapshot(sidebar)).running, false);
  await until(() => latest(sidebar).history.find((e) => e.id === id)?.running, 'running chat indexed');
  await sidebar.send({ type: 'prefs', prefs: PREFS });
  await sidebar.send({ type: 'openChat', id });
  const back = await snapshot(sidebar);
  assert.deepEqual([back.conversation.id, back.running, back.prefs.autonomy, back.queue.length], [id, true, 'full', 1]);
  await sidebar.send({ type: 'openChat', id: y.id });
  assert.equal((await snapshot(sidebar)).conversation.id, y.id);
  writeFileSync(release, 'ok');
  await first;
  await until(() => onDisk(id)?.messages.filter((m) => m.role === 'agent' && m.status === 'done').length === 2, 'both replies saved to first chat');
  assert.equal((await snapshot(sidebar)).conversation.messages.length, 1);
  assert.equal(context.workspaceState.get('harness.lastConversation'), y.id);
  assert.equal(mock.panels.length, 0);
  await sidebar.send({ type: 'openChat', id });
  assert.equal((await snapshot(sidebar)).conversation.messages.filter((m) => m.role === 'agent').length, 2);
  assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 2);
});

test('P01S15: per-page replies with overlapping requests, background work and steering', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-questions-'));
  const bin = join(dir, 'cli');
  writeFileSync(bin, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('2.1.345'); process.exit(); }
if (!process.argv.includes('--permission-prompt-tool')) process.exit();
const out = m => console.log(JSON.stringify(m));
let first = true;
const ask = id => out({ type: 'control_request', request_id: id, request: {
  subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: id,
  input: { questions: [{ question: 'Tests?', options: [{ label: 'Unit' }, { label: 'Full' }] }] }
} });
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const ev = JSON.parse(line);
  if (ev.type === 'user') {
    if (!first) return out({ ...ev, isReplay: true });
    first = false;
    out({ type: 'system', subtype: 'init', session_id: 'test-' + process.pid });
    out({ type: 'system', subtype: 'task_started', task_id: 'x', description: 'bg', is_backgrounded: true });
    ask('same1'); ask('same2');
  } else if (ev.type === 'control_response') {
    const { response: r, request_id: id } = ev.response;
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: !!r.message, content: r.message || 'ok' }] } });
    if (id === 'same2') {
      setTimeout(() => {
        out({type:'result',subtype:'success',result:'waiting'});
        setTimeout(() => {
          out({type:'system',subtype:'task_notification',task_id:'x',status:'completed'});
          out({type:'system',subtype:'init'});
          out({type:'assistant',message:{content:[{type:'text',text:'BG-END'}]}});
          out({type:'result',subtype:'success',result:'BG-END'});
        },50);
      },500);
    }
  }
});
`, { mode: 0o755 });
  if (process.platform === 'win32') writeFileSync(bin + '.cmd', '@node "%~dp0cli" %*\r\n');
  const { sidebar, dispose } = startHost({ settings: { 'harness.agents.claude.path': bin } });
  t.after(dispose);
  await snapshot(sidebar);
  await until(() => latest(sidebar)?.agents.every((a) => a.installed) || undefined, 'agents');
  const a = await moveSidebar(sidebar);
  await a.webview.send({ type: 'newChat' });
  const b = mock.panels.at(-1)!;
  const cards = (w: Web) => latest(w)?.conversation.messages.flatMap((m) => m.questions ?? []) || [];
  const state = strings().host.tabStatus;
  const start = (w: Web, text: string) => w.send({ type: 'send', text: '@claude ' + text, prefs: { ...PREFS, autonomy: 'full' } });
  const ra = start(a.webview, 'Alpha'), rb = start(b.webview, 'Beta');
  await until(() => cards(a.webview).length === 2 && cards(b.webview).length === 2 || undefined, 'cards');
  for (const panel of [a,b]) assert.ok(panel.title?.endsWith(state.waiting), panel.title);
  for (const panel of [a,b]) assert.deepEqual(icon(panel), ['waiting', '#8A5D00', '#D9A938'], 'whichever chat it is');
  const [first, second] = cards(a.webview);
  const answer = { type:'answerQuestion',cardId:first.id,reply:{answers:{0:{options:['0']}}} };
  await b.webview.send(answer);
  await a.webview.send({ type: 'send', text: '@claude Also note this', priority: true, prefs: PREFS });
  await until(() => latest(a.webview).conversation.messages.some((m) => m.steered?.length) || undefined, 'steer');
  assert.equal(cards(a.webview)[0].status, 'waiting');
  await a.webview.send(answer);
  await until(() => cards(a.webview)[0].status === 'answered' || undefined, 'answer');
  assert.ok(a.title?.endsWith(state.waiting));
  await a.webview.send({type:'answerQuestion',cardId:second.id,reply:{cancel:true}});
  await until(() => icon(a)[0] === 'running' || undefined, 'not waiting');
  assert.ok(!a.title?.includes(state.waiting));
  assert.ok(b.title?.endsWith(state.waiting));
  assert.deepEqual(cards(b.webview).map((c)=>c.status),['waiting','waiting']);
  await ra;
  const result = (await snapshot(a.webview)).conversation.messages.find((m)=>m.questions)!;
  assert.equal(result.questions![1].status, 'cancelled');
  assert.equal(result.background![0].status, 'completed');
  assert.match(messageText(result), /BG-END/);
  const rows = messageRows(JSON.parse(JSON.stringify([result])));
  assert.deepEqual(rows.flatMap(row => row.piece?.card ?? []), [first.id, second.id]);
  assert.equal(rows.at(-1)?.piece?.card, undefined);
  assert.ok(rows.at(-1)?.piece?.parts.some(p => p.type === 'text' && p.text.includes('BG-END')));
  await b.webview.send({type:'stop', work: undefined, chat: latest(b.webview).conversation.id});
  b.dispose();
  await rb;
});
