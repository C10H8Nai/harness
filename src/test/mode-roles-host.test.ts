// Roles picked per chat (P01S08C01) in the extension host: what is saved where, so a reload brings each chat's roles back.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClaudeAdapter } from '../core/agents/claude';
import type { Effort, Prefs, ViewState } from '../core/types';
import { deactivate } from '../extension';
import { PREFS, startHost, until } from './session-host';
import { changeSetting, fakeWebview, memento, mock } from './vscode-mock';

process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'harness-roles-host-'));
type Web = ReturnType<typeof fakeWebview>;
const latest = (web: Web) => web.posted.filter((m) => m.type === 'state').at(-1)?.state as ViewState;
async function snapshot(web: Web) {
  await web.send({ type: 'ready' });
  return latest(web);
}
async function moveSidebar(sidebar: Web) {
  const opening = mock.commands.get('harness.openInEditor')!();
  await until(() => sidebar.posted.at(-1)?.type === 'takeDraft' || undefined, 'draft requested');
  await sidebar.send({ type: 'sidebarDraft', draft: { text: '', attachments: [] } });
  await opening;
  return mock.panels.at(-1)!;
}

test('roles (review 7): the sidebar moved to a tab keeps its roles there; the new sidebar inherits the pick, after a reload too', async () => {
  const globalState = memento(), workspaceState = memento();
  const picked: Prefs = { ...PREFS, roles: { lead: 'codex' } };
  let host = startHost({ globalState, workspaceState });
  try {
    await snapshot(host.sidebar);
    await host.sidebar.send({ type: 'prefs', prefs: picked, picked: 'lead' });
    assert.deepEqual(workspaceState.get<Prefs>('harness.sidebarPrefs')?.roles, { lead: 'codex' }, 'the sidebar saves its pick');
    assert.deepEqual(globalState.get<Prefs>('harness.prefs')?.roles, { lead: 'codex' });

    const tab = await moveSidebar(host.sidebar);
    assert.deepEqual((await snapshot(tab.webview)).prefs.roles, { lead: 'codex' }, 'the chat keeps its roles in the tab');
    assert.deepEqual((await snapshot(host.sidebar)).prefs.roles, { lead: 'codex' });
    assert.deepEqual(workspaceState.get<Prefs>('harness.sidebarPrefs')?.roles, { lead: 'codex' });
  } finally {
    await deactivate();
    host.dispose();
  }
  host = startHost({ globalState, workspaceState });
  try {
    assert.deepEqual((await snapshot(host.sidebar)).prefs.roles, { lead: 'codex' });
  } finally {
    await deactivate();
    host.dispose();
  }
});

test('P01S04C10: one send mode for every open chat, new tab and window, saved in the user settings', async () => {
  let host = startHost();
  try {
    await snapshot(host.sidebar);
    const tab = (await moveSidebar(host.sidebar)).webview;
    assert.deepEqual([(await snapshot(tab)).sendMode, (await snapshot(host.sidebar)).sendMode], ['queue', 'queue']);
    await tab.send({ type: 'sendMode', mode: 'steer' });
    await until(() => [tab, host.sidebar].every((w) => latest(w).sendMode === 'steer') || undefined, 'both chats follow');
    assert.equal(mock.settings['harness.sendMode'], 'steer');
    await tab.send({ type: 'newChat' });
    assert.equal((await snapshot(mock.panels.at(-1)!.webview)).sendMode, 'steer');
    // Another window, or the settings editor, changes the same setting.
    changeSetting('harness.sendMode', 'queue');
    await until(() => [tab, host.sidebar].every((w) => latest(w).sendMode === 'queue') || undefined, 'an outside change');
  } finally {
    await deactivate();
    host.dispose();
  }
  host = startHost({ settings: { 'harness.sendMode': 'steer' } });
  try {
    assert.equal((await snapshot(host.sidebar)).sendMode, 'steer', 'kept after a reload');
    changeSetting('harness.sendMode', 'later');
    assert.equal((await snapshot(host.sidebar)).sendMode, 'queue', 'a hand-written value Harness does not know');
  } finally {
    await deactivate();
    host.dispose();
  }
});

test('P01S08C03: a new tab starts from the last choice of each setting, never from what an older tab sends', async () => {
  const globalState = memento();
  const { modelEfforts } = ClaudeAdapter.prototype;
  const host = startHost({ globalState });
  try {
    await snapshot(host.sidebar);
    const a = (await moveSidebar(host.sidebar)).webview;
    const fresh = async (from: Web) => {
      await from.send({ type: 'newChat' });
      return mock.panels.at(-1)!.webview;
    };
    const old: Prefs = { ...PREFS, autonomy: 'full', models: { claude: 'opus' }, efforts: { claude: 'max' } };
    await a.send({ type: 'prefs', prefs: old });
    const b = await fresh(a);
    assert.deepEqual((await snapshot(b)).prefs, old);
    const own: Prefs = { ...PREFS, models: { claude: 'opus', codex: 'gpt' }, efforts: { claude: 'max' }, agents: ['claude', 'codex'] };
    await b.send({ type: 'prefs', prefs: { ...own, autonomy: 'full' } });
    await b.send({ type: 'prefs', prefs: own });

    // The older tab still has full access and none of B's picks: a message or a command from it is no choice.
    await a.send({ type: 'send', text: '', prefs: { ...old, profile: 'eco' } });
    await a.send({ type: 'nativeCommand', text: '', agent: 'claude', name: 'x', args: '', prefs: old, chat: 'another' });
    assert.deepEqual((await snapshot(await fresh(a))).prefs, own);
    // Nor are its other settings when one is changed there: each setting, and each member's model, on its own.
    await a.send({ type: 'prefs', prefs: { ...old, profile: 'max', autopilot: true, models: {}, efforts: { claude: 'max', gemini: 'low' } } });
    const c = await fresh(a);
    assert.deepEqual((await snapshot(c)).prefs, { ...own, profile: 'max', autopilot: true, models: { codex: 'gpt' }, efforts: { claude: 'max', gemini: 'low' } });
    const { agents: _, ...everyone } = latest(c).prefs;
    await c.send({ type: 'prefs', prefs: everyone });
    assert.deepEqual((await snapshot(await fresh(b))).prefs, everyone);
    assert.equal((await snapshot(a)).prefs.autonomy, 'full', 'open tabs keep their own');
    assert.deepEqual((await snapshot(b)).prefs, own);

    // Opus 4.6 has no xhigh: the menu unpins it with the switch. An effort picked in another tab meanwhile stays, if it fits.
    ClaudeAdapter.prototype.modelEfforts = () => ({ older: ['low', 'high'] });
    const pinned = (model: string, effort?: Effort): Prefs => ({ ...PREFS, models: { claude: model }, efforts: { claude: effort } });
    for (const [picked, kept] of [['low', 'low'], ['max', undefined]] as const) {
      await a.send({ type: 'prefs', prefs: pinned('opus') });
      await a.send({ type: 'prefs', prefs: pinned('opus', 'xhigh') });
      await b.send({ type: 'prefs', prefs: pinned('opus') });
      await b.send({ type: 'prefs', prefs: pinned('opus', picked) });
      await a.send({ type: 'prefs', prefs: pinned('older') });
      const { models, efforts } = (await snapshot(await fresh(a))).prefs;
      assert.deepEqual([models?.claude, efforts?.claude], ['older', kept]);
    }
  } finally {
    ClaudeAdapter.prototype.modelEfforts = modelEfforts;
    await deactivate();
    host.dispose();
  }
});

test('P01S08C02: only the field explicitly chosen sets the next tab default, even from a stale tab', async () => {
  const globalState = memento(), workspaceState = memento();
  const host = startHost({ globalState, workspaceState });
  try {
    await snapshot(host.sidebar);
    const tab = (await moveSidebar(host.sidebar)).webview;
    const team: Prefs = { ...PREFS, mode: 'team', roles: { lead: 'claude' } };
    await tab.send({ type: 'prefs', prefs: { ...PREFS, mode: 'team' }, picked: 'mode' });
    await tab.send({ type: 'prefs', prefs: team, picked: 'lead' });
    const aside: Prefs = { ...PREFS, roles: { moderator: 'codex' } };
    await host.sidebar.send({ type: 'prefs', prefs: aside, picked: 'moderator' });
    await host.sidebar.send({ type: 'prefs', prefs: { ...aside, autopilot: true } });
    await host.sidebar.send({ type: 'send', text: '', prefs: aside });
    await tab.send({ type: 'newChat' });
    const fresh = mock.panels.at(-1)!.webview;
    const prefs = (await snapshot(fresh)).prefs;
    assert.equal(prefs.mode, 'team');
    assert.deepEqual(prefs.roles, { lead: 'claude', moderator: 'codex' });
    assert.deepEqual((await snapshot(tab)).prefs.roles, team.roles);
    await tab.send({ type: 'prefs', picked: 'lead', prefs: { ...team, roles: undefined } });
    assert.deepEqual(globalState.get<Prefs>('harness.prefs')?.roles, { moderator: 'codex' });
    assert.deepEqual((await snapshot(fresh)).prefs.roles, prefs.roles);
    // The memento can also be updated by another window while this controller is alive.
    await globalState.update('harness.prefs', { ...prefs, mode: 'brainstorm' });
    await tab.send({ type: 'prefs', prefs: team });
    await tab.send({ type: 'newChat' });
    assert.equal((await snapshot(mock.panels.at(-1)!.webview)).prefs.mode, 'brainstorm');
  } finally {
    await deactivate();
    host.dispose();
  }
});
