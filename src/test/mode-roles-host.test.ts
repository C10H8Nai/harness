// Roles picked per chat (P01S08C01) in the extension host: what is saved where, so a reload brings each chat's roles back.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Prefs, ViewState } from '../core/types';
import { deactivate } from '../extension';
import { PREFS, startHost, until } from './session-host';
import { fakeWebview, memento, mock } from './vscode-mock';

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

test('roles (review 7): the sidebar moved to a tab keeps its roles there; the new sidebar is automatic, after a reload too', async () => {
  const globalState = memento(), workspaceState = memento();
  const picked: Prefs = { ...PREFS, roles: { lead: 'codex' } };
  let host = startHost({ globalState, workspaceState });
  try {
    await snapshot(host.sidebar);
    await host.sidebar.send({ type: 'prefs', prefs: picked });
    assert.deepEqual(workspaceState.get<Prefs>('harness.sidebarPrefs')?.roles, { lead: 'codex' }, 'the sidebar saves its pick');
    assert.equal(globalState.get<Prefs>('harness.prefs')?.roles, undefined, 'new chats do not inherit it');

    const tab = await moveSidebar(host.sidebar);
    assert.deepEqual((await snapshot(tab.webview)).prefs.roles, { lead: 'codex' }, 'the chat keeps its roles in the tab');
    assert.equal((await snapshot(host.sidebar)).prefs.roles, undefined, 'the new sidebar chat is automatic');
    assert.equal(workspaceState.get<Prefs>('harness.sidebarPrefs')?.roles, undefined, 'and saved so');
  } finally {
    await deactivate();
    host.dispose();
  }
  host = startHost({ globalState, workspaceState });
  try {
    assert.equal((await snapshot(host.sidebar)).prefs.roles, undefined, 'a reload brings the sidebar back automatic');
  } finally {
    await deactivate();
    host.dispose();
  }
});
