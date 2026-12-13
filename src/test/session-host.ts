import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { newConversation } from '../core/orchestrator';
import type { Conversation, ViewState } from '../core/types';
import { SharedHistory } from '../host/sharedHistory';
import { activate } from '../extension';
import { fakeCli } from './helpers';
import * as vscode from './vscode-mock';

export async function until<T>(fn: () => T | undefined, what: string, ms = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A promise the test opens by hand: through `vscode.mock.fsGate` it holds a read or write exactly until then. */
export function gate() {
  let open!: () => void;
  const held = new Promise<void>((r) => (open = r));
  return { held, open };
}

export const PREFS = { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: false } as const;

/**
 * A stand-in CLI that answers `--version`, quota and model-list queries, then stays silent: a run that never sends a
 * token. A node script, so it runs on Windows too (`cli.cmd` is the shim npm would write).
 */
/** `early`: the recorded answer streams at once and only its result waits for the release. */
export function silentCli(control?: { calls: string; release: string; early?: boolean }): string {
  const bin = join(mkdtempSync(join(tmpdir(), 'harness-silent-')), 'cli');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.0.0-fake'); process.exit(0); }
// Quota and model-list queries (\`-p /usage\`, \`codex app-server\`, \`-p --input-format …\`, \`gemini models\`).
if (args[0] === 'app-server' || args[0] === 'models' || (args[0] === '-p' && (args[1] === '/usage' || args[1] === '--input-format'))) process.exit(0);
const control = ${JSON.stringify(control ?? null)};
if (control) {
  const fs = require('node:fs');
  fs.appendFileSync(control.calls, JSON.stringify(args) + '\\n');
  const reply = fs.readFileSync(${JSON.stringify(resolve(__dirname, '../src/test/fixtures/claude-stream.jsonl'))}, 'utf8');
  const lines = reply.trimEnd().split('\\n');
  if (control.early) process.stdout.write(lines.slice(0, -1).join('\\n') + '\\n');
  const poll = setInterval(() => {
    if (!fs.existsSync(control.release)) return;
    clearInterval(poll);
    process.stdout.write(control.early ? lines[lines.length - 1] + '\\n' : reply);
  }, 20);
  setTimeout(() => process.exit(1), 30000).unref();
} else setTimeout(() => {}, 30000);
`,
  );
  chmodSync(bin, 0o755);
  if (process.platform === 'win32') writeFileSync(`${bin}.cmd`, '@node "%~dp0\\cli" %*\r\n');
  return bin;
}

export function chat(title: string): Conversation {
  const c = newConversation();
  c.title = title;
  c.messages.push({ id: randomUUID(), role: 'user', parts: [{ type: 'text', text: title }], status: 'done', createdAt: Date.now() });
  return c;
}

/**
 * Activates the extension on a workspace whose storage already holds `saved` (the window's last chat: `last`).
 * The sidebar view opens too, as in VS Code.
 */
export function startHost(
  opts: { saved?: Conversation[]; last?: string; settings?: Record<string, unknown>; fsGate?: typeof vscode.mock.fsGate; globalState?: ReturnType<typeof vscode.memento>; workspaceState?: ReturnType<typeof vscode.memento> } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'harness-restore-'));
  vscode.mock.workspaceDir = join(root, 'project');
  mkdirSync(vscode.mock.workspaceDir);
  vscode.mock.panels.length = 0;
  vscode.window.tabGroups.activeTabGroup.viewColumn = 1;
  vscode.mock.executed.length = 0;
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
  const workspaceState = opts.workspaceState ?? vscode.memento();
  for (const c of opts.saved ?? []) writeFileSync(join(chats, `${c.id}.json`), JSON.stringify(c));
  void workspaceState.update('harness.conversations', (opts.saved ?? []).map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt })));
  if (opts.last) void workspaceState.update('harness.lastConversation', opts.last);
  const context: any = {
    subscriptions: [],
    extensionUri: vscode.Uri.file(resolve(__dirname, '..')),
    globalStorageUri: Object.assign(vscode.Uri.file(join(root, 'global')), { scheme: 'vscode-userdata' }),
    storageUri: vscode.Uri.file(join(root, 'workspace')),
    globalState: opts.globalState ?? vscode.memento(),
    workspaceState,
    secrets: vscode.secretStorage(),
  };
  activate(context);
  const sidebar = vscode.fakeWebview();
  vscode.mock.viewProviders.get('harness.chat').resolveWebviewView({ webview: sidebar, onDidDispose: () => {} });
  const states = (w: ReturnType<typeof vscode.fakeWebview>) => w.posted.filter((m) => m.type === 'state').map((m) => m.state as ViewState);
  const local = SharedHistory.local(vscode.mock.workspaceDir, context.globalStorageUri.fsPath, () => {});
  const onDisk = (id: string): Conversation | undefined => {
    const f = join(local?.dir ?? chats, `${id}.json`);
    if (!existsSync(f)) return;
    const data = JSON.parse(readFileSync(f, 'utf8'));
    return local ? data.chat : data;
  };
  const restore = (state: unknown) => {
    const panel = vscode.fakePanel();
    const done = vscode.mock.panelSerializers.get('harness.panel').deserializeWebviewPanel(panel, state) as Promise<void>;
    return { panel, done };
  };
  const dispose = () => {
    for (const d of context.subscriptions) d.dispose?.();
  };
  return { context, sidebar, states, onDisk, restore, dispose, historyDir: local?.dir };
}
