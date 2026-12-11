import * as vscode from 'vscode';
import { Controller } from './host/controller';

let controller: Controller | undefined;

/** A command's brand argument: VS Code may pass something else (a URI from a menu), which means none. */
const brandArg = (brand: unknown) => (typeof brand === 'string' ? brand : undefined);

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
    vscode.commands.registerCommand('harness.newChat', () => c.newChat()),
    vscode.commands.registerCommand('harness.openInEditor', () => c.openInEditor()),
    vscode.commands.registerCommand('harness.refreshAgents', () => c.refreshAgents().then(() => c.refreshLimits(undefined, true))),
    vscode.commands.registerCommand('harness.showLog', () => log.show()),
    vscode.commands.registerCommand('harness.addMember', () => c.addMember()),
    // A brand's type id may come with the command (from the add-member wizard); without one the user picks.
    vscode.commands.registerCommand('harness.openBridgeGuide', (brand?: string) => c.openBridgeGuide(brandArg(brand))),
    vscode.commands.registerCommand('harness.draftBridge', (brand?: string) => c.draftBridge(brandArg(brand))),
    vscode.commands.registerCommand('harness.copyOnboarding', (brand?: string) => c.copyOnboarding(brandArg(brand))),
    vscode.commands.registerCommand('harness.openDescriptorDir', () => c.openDescriptorDir()),
    vscode.commands.registerCommand('harness.telegram.connect', () => c.telegram.connect()),
    vscode.commands.registerCommand('harness.telegram.disconnect', () => c.telegram.disconnect()),
  );

  void c.init();
}

// The controller is in context.subscriptions, so VS Code disposes it (and stops running agents).
export function deactivate(): void {
  controller = undefined;
}
