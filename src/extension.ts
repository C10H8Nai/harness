import * as vscode from 'vscode';
import { Controller } from './host/controller';

let controller: Controller | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('Harness', { log: true });
  controller = new Controller(context, log);
  const c = controller;

  context.subscriptions.push(
    log,
    c,
    vscode.window.registerWebviewViewProvider(
      'harness.chat',
      {
        resolveWebviewView(view) {
          const detach = c.attach(view.webview);
          view.onDidDispose(() => detach.dispose());
        },
      },
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
    // Brings the editor panel back after a window reload (activation event `onWebviewPanel:harness.panel`).
    vscode.window.registerWebviewPanelSerializer('harness.panel', {
      deserializeWebviewPanel: (panel, state) => c.restorePanel(panel, state),
    }),
    vscode.commands.registerCommand('harness.sidebar.newChat', () => c.newSidebarChat()),
    vscode.commands.registerCommand('harness.newChat', () => c.newChat()),
    vscode.commands.registerCommand('harness.openInEditor', () => c.openInEditor()),
    // 編輯器標題列回到最近使用的團隊分頁。
    vscode.commands.registerCommand('harness.open', () => c.revealEditor()),
    // 團隊分頁自己的標題列：在同一群組開新的對話分頁。
    vscode.commands.registerCommand('harness.newTab', () => c.newTab()),
    vscode.commands.registerCommand('harness.refreshAgents', () => c.refreshAgents().then(() => c.refreshLimits(undefined, true))),
    vscode.commands.registerCommand('harness.showLog', () => log.show()),
    vscode.commands.registerCommand('harness.addMember', () => c.addMember()),
    vscode.commands.registerCommand('harness.telegram.connect', () => c.telegram.connect()),
    vscode.commands.registerCommand('harness.telegram.disconnect', () => c.telegram.disconnect()),
    // The webview's context menu passes the link's `data-vscode-context`.
    vscode.commands.registerCommand('harness.copyLink', (context: unknown) => c.copyLink(context)),
  );

  void c.init();
}

// VS Code waits for the promise (briefly): the chat on screen is written before the window goes. The controller is
// also in context.subscriptions; disposing it afterwards reuses the same shutdown.
export function deactivate(): Promise<void> | undefined {
  const c = controller;
  controller = undefined;
  return c?.shutdown();
}
