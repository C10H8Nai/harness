// Roles picked per chat (P01S08C01) in the extension host: what is saved where, so a reload brings each chat's roles back.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Prefs, ViewState } from '../core/types';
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
