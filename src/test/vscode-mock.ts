// Minimal stand-in for the `vscode` module: enough of the API for the extension host code to run in Node tests.
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { ViewReceiver } from '../viewSync';
import { dirname, join } from 'node:path';

const pkg = require('../../package.json');

export class Uri {
  readonly scheme = 'file';
  private constructor(readonly fsPath: string) {}
  static file(p: string) {
    return new Uri(p);
  }
  static parse(s: string) {
    return new Uri(s.replace(/^file:\/\//, ''));
  }
  static joinPath(base: Uri, ...parts: string[]) {
    return new Uri(join(base.fsPath, ...parts));
  }
  toString() {
    return `file://${this.fsPath}`;
  }
}

export class Disposable {
  constructor(private readonly fn: () => void) {}
  static from(...all: { dispose(): void }[]) {
    return new Disposable(() => all.forEach((d) => d.dispose()));
  }
  dispose() {
    this.fn();
  }
}

export class RelativePattern {
  constructor(readonly base: { name: string }, readonly pattern: string) {}
}

export class CancellationTokenSource {
  private readonly fns: (() => void)[] = [];
  readonly token = { isCancellationRequested: false, onCancellationRequested: (fn: () => void) => void this.fns.push(fn) };
  cancel() {
    this.token.isCancellationRequested = true;
    for (const fn of this.fns) fn();
  }
}

export class Range {
  constructor(
    readonly startLine: number,
    readonly startCol: number,
    readonly endLine: number,
    readonly endCol: number,
  ) {}
}

export enum StatusBarAlignment {
  Left = 1,
  Right = 2,
}
export enum ConfigurationTarget {
  Global = 1,
  Workspace = 2,
  WorkspaceFolder = 3,
}
export const QuickInputButtons = { Back: { iconPath: 'back' } };
export enum ViewColumn {
  Active = -1,
  Beside = -2,
  One = 1,
}

/** Test hooks: settings overrides, the registered view provider, opened documents, warnings. */
export const mock = {
  settings: {} as Record<string, unknown>,
  workspaceDir: '',
  trusted: true,
  viewProviders: new Map<string, any>(),
  /** Webview panel serializers by view type: a test plays VS Code restoring a panel after a reload. */
  panelSerializers: new Map<string, any>(),
  commands: new Map<string, (...a: any[]) => any>(),
  panels: [] as ReturnType<typeof fakePanel>[],
  executed: [] as string[],
  opened: [] as { path: string; selection?: Range; viewColumn?: number }[],
  warnings: [] as string[],
  confirmNextWarning: false,
  clipboard: '',
  /** Answers for the next pickers and prompts: an item's label or id, a string, a button label. */
  quickPick: undefined as string | undefined,
  /** The labels each picker offered. */
  picks: [] as string[][],
  /** Searches of the project so far, by glob, and what the next ones find: absolute paths. */
  searches: [] as string[],
  /** For each of them, the workspace folder searched; `*`: all. */
  searchedIn: [] as string[],
  search: undefined as ((glob: string) => string[] | Promise<string[]>) | undefined,
  /** Who watches the project's files: for new ones, and for those gone. */
  onCreate: new Set<(uri: Uri) => void>(),
  onDelete: new Set<(uri: Uri) => void>(),
  /** Titles of the progress notifications, and what cancels the latest. */
  progress: [] as string[],
  cancelProgress: undefined as (() => void) | undefined,
  inputBox: undefined as string | undefined,
  infoButton: undefined as string | undefined,
  infos: [] as string[],
  onWindowState: new Set<(s: { focused: boolean }) => void>(),
  external: [] as string[],
  /** The file or folder the next open dialog picks; undefined cancels it. */
  openDialog: undefined as string | undefined,
  /** Called before each file read and write: a promise it returns holds that read or write until the test lets it go. */
  fsGate: undefined as ((op: 'read' | 'write', path: string) => Promise<void> | undefined) | undefined,
  /** Who listens to settings changes; `changeSetting` tells them. */
  configListeners: new Set<(e: { affectsConfiguration(section: string): boolean }) => void>(),
  /** Settings a workspace sets, which win over the user's. */
  workspaceSettings: {} as Record<string, unknown>,
  /** The next settings write fails with this message. */
  updateFails: undefined as string | undefined,
  /**
   * Answers for the quick inputs, in order: an item's label to pick, or the text to type (typed again while it is
   * refused); `←` presses Back, `✕` closes it, `…` leaves it open until it goes away by itself. A function answers
   * from what the input shows.
   */
  quickInputs: [] as (string | ((shown: QuickShown) => string))[],
  /** What each quick input showed when it was answered. */
  quickShown: [] as QuickShown[],
};

export interface QuickShown {
  step?: number;
  placeholder?: string;
  prompt?: string;
  items?: string[];
  value?: string;
  /** What a typed answer was refused with. */
  refused: string[];
}

/** A quick pick or input box that answers itself from `mock.quickInputs` once shown and done loading. */
function quickInput(kind: 'pick' | 'input') {
  const event = <T>() => {
    const fns = new Set<(v: T) => void>();
    return { on: (fn: (v: T) => void) => (fns.add(fn), new Disposable(() => fns.delete(fn))), fire: (v: T) => fns.forEach((f) => f(v)) };
  };
  const accept = event<void>();
  const hide = event<void>();
  const button = event<unknown>();
  const change = event<string>();
  let disposed = false;
  const w: any = {
    items: [],
    activeItems: [],
    selectedItems: [],
    buttons: [],
    busy: false,
    value: '',
    onDidAccept: accept.on,
    onDidHide: hide.on,
    onDidTriggerButton: button.on,
    onDidChangeValue: change.on,
    dispose() { disposed = true; },
    show() {
      void answer();
    },
  };
  const answer = async () => {
    for (let i = 0; i < 500 && !disposed && (w.busy || (kind === 'pick' && !w.items.length)); i++) await new Promise((r) => setTimeout(r, 20));
    if (disposed) return;
    const shown: QuickShown = {
      step: w.step,
      placeholder: w.placeholder,
      prompt: w.prompt,
      ...(kind === 'pick' ? { items: w.items.map((i: any) => i.label) } : { value: w.value }),
      refused: [],
    };
    mock.quickShown.push(shown);
    for (;;) {
      const next = mock.quickInputs.shift();
      const a = typeof next === 'function' ? next(shown) : next;
      if (a === undefined || a === '✕') return hide.fire();
      if (a === '…') return;
      if (a === '←') return button.fire(QuickInputButtons.Back);
      if (kind === 'pick') {
        const item = w.items.find((i: any) => i.label === a);
        if (!item) {
          mock.warnings.push(`no item "${a}" in ${JSON.stringify(shown.items)}`);
          return hide.fire();
        }
        w.selectedItems = [item];
        return accept.fire();
      }
      w.value = a;
      change.fire(a);
      if (!w.validationMessage) return accept.fire();
      shown.refused.push(w.validationMessage);
    }
  };
  return w;
}

/** Changes a setting as the user would, and fires the settings-changed event. */
export function changeSetting(key: string, value: unknown): void {
  mock.settings[key] = value;
  for (const fn of mock.configListeners) fn({ affectsConfiguration: (section) => key === section || key.startsWith(`${section}.`) });
}

const defaults: Record<string, unknown> = Object.fromEntries(
  Object.entries(pkg.contributes.configuration.properties as Record<string, { default: unknown }>).map(([k, v]) => [k, v.default]),
);

export const workspace = {
  get workspaceFolders() {
    return mock.workspaceDir ? [{ uri: Uri.file(mock.workspaceDir), name: 'test-project', index: 0 }] : undefined;
  },
  getConfiguration(section: string) {
    const key = (k: string) => `${section}.${k}`;
    return {
      get<T>(k: string, def?: T): T {
        const full = key(k);
        const set = full in mock.workspaceSettings ? mock.workspaceSettings : mock.settings;
        return (full in set ? set[full] : full in defaults ? defaults[full] : def) as T;
      },
      inspect<T>(k: string) {
        const full = key(k);
        return { key: full, defaultValue: defaults[full] as T, globalValue: mock.settings[full] as T | undefined, workspaceValue: mock.workspaceSettings[full] as T | undefined };
      },
      async update(k: string, value: unknown, target?: ConfigurationTarget) {
        if (mock.updateFails) throw new Error(mock.updateFails);
        // VS Code writes the settings file before the value changes: two writes started together both read the old one.
        await new Promise((r) => setTimeout(r, 5));
        if (target !== ConfigurationTarget.Workspace) return changeSetting(key(k), value);
        mock.workspaceSettings[key(k)] = value;
        for (const fn of mock.configListeners) fn({ affectsConfiguration: (section) => key(k) === section || key(k).startsWith(`${section}.`) });
      },
    };
  },
  get isTrusted() {
    return mock.trusted;
  },
  onDidChangeConfiguration: (fn: (e: { affectsConfiguration(section: string): boolean }) => void) => {
    mock.configListeners.add(fn);
    return new Disposable(() => mock.configListeners.delete(fn));
  },
  onDidGrantWorkspaceTrust: () => new Disposable(() => {}),
  fs: {
    readFile: async (u: Uri) => {
      await mock.fsGate?.('read', u.fsPath);
      return new Uint8Array(await readFile(u.fsPath));
    },
    writeFile: async (u: Uri, data: Uint8Array) => {
      await mock.fsGate?.('write', u.fsPath);
      await mkdir(dirname(u.fsPath), { recursive: true });
      await writeFile(u.fsPath, data);
    },
    createDirectory: async (u: Uri) => void (await mkdir(u.fsPath, { recursive: true })),
    delete: async (u: Uri) => rm(u.fsPath, { force: true, recursive: true }),
    copy: async (from: Uri, to: Uri) => {
      await mkdir(dirname(to.fsPath), { recursive: true });
      await copyFile(from.fsPath, to.fsPath);
    },
    stat: async (u: Uri) => stat(u.fsPath),
  },
  findFiles: async (include: string | RelativePattern, _exclude?: string, _max?: number, token?: { isCancellationRequested: boolean }) => {
    const glob = typeof include === 'string' ? include : include.pattern;
    mock.searches.push(glob);
    mock.searchedIn.push(typeof include === 'string' ? '*' : include.base.name);
    const found = (await mock.search?.(glob)) ?? [];
    return token?.isCancellationRequested ? [] : found.map((path) => Uri.file(path));
  },
  createFileSystemWatcher: () => {
    // Its own listeners only: the host of the test before may still be closing.
    const own: Disposable[] = [];
    const on = (fns: Set<(uri: Uri) => void>) => (fn: (uri: Uri) => void) => {
      const listener = new Disposable(() => fns.delete(fn));
      fns.add(fn);
      own.push(listener);
      return listener;
    };
    return { onDidCreate: on(mock.onCreate), onDidDelete: on(mock.onDelete), dispose: () => own.forEach((d) => d.dispose()) };
  },
  onDidChangeWorkspaceFolders: () => new Disposable(() => {}),
};

const outputChannel = () => ({ info: () => {}, error: () => {}, show: () => {}, dispose: () => {} });

export const window = {
  state: { focused: true },
  onDidChangeWindowState(fn: (s: { focused: boolean }) => void) {
    mock.onWindowState.add(fn);
    return new Disposable(() => mock.onWindowState.delete(fn));
  },
  tabGroups: { activeTabGroup: { viewColumn: 1 } },
  createOutputChannel: outputChannel,
  createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show: () => {}, dispose: () => {} }),
  registerWebviewViewProvider(id: string, provider: any) {
    mock.viewProviders.set(id, provider);
    return new Disposable(() => mock.viewProviders.delete(id));
  },
  registerWebviewPanelSerializer(viewType: string, serializer: any) {
    mock.panelSerializers.set(viewType, serializer);
    return new Disposable(() => mock.panelSerializers.delete(viewType));
  },
  createWebviewPanel: (_type: string, _title: string, column: number) => {
    const active = window.tabGroups.activeTabGroup.viewColumn;
    const panel = fakePanel(column === ViewColumn.Active ? active : column === ViewColumn.Beside ? active + 1 : column);
    mock.panels.push(panel);
    panel.setActive(true);
    return panel;
  },
  showTextDocument: async (uri: Uri, opts?: { selection?: Range; viewColumn?: number }) => {
    mock.opened.push({ path: uri.fsPath, selection: opts?.selection, viewColumn: opts?.viewColumn });
  },
  showWarningMessage: async (m: string, options?: { modal?: boolean }, button?: string) => {
    mock.warnings.push(m);
    if (options?.modal && mock.confirmNextWarning) {
      mock.confirmNextWarning = false;
      return button;
    }
  },
  showOpenDialog: async () => (mock.openDialog ? [Uri.file(mock.openDialog)] : undefined),
  showErrorMessage: async (m: string) => {
    mock.warnings.push(m);
  },
  showInformationMessage: async (m: string, ...buttons: string[]) => {
    mock.infos.push(m);
    return buttons.find((b) => b === mock.infoButton);
  },
  /** Runs the task at once; `mock.cancelProgress` cancels it. */
  withProgress: async (o: { title?: string }, task: (progress: { report(v: unknown): void }, token: { onCancellationRequested(fn: () => void): void }) => Promise<unknown>) => {
    mock.progress.push(o.title ?? '');
    return task({ report: () => {} }, { onCancellationRequested: (fn) => void (mock.cancelProgress = fn) });
  },
  showQuickPick: async (items: { label: string; id?: string }[]) => {
    mock.picks.push(items.map((i) => i.label));
    return mock.quickPick === undefined ? undefined : items.find((i) => i.id === mock.quickPick || i.label === mock.quickPick);
  },
  createQuickPick: () => quickInput('pick'),
  createInputBox: () => quickInput('input'),
  showInputBox: async () => mock.inputBox,
};

export const commands = {
  registerCommand(id: string, fn: (...a: any[]) => any) {
    mock.commands.set(id, fn);
    return new Disposable(() => mock.commands.delete(id));
  },
  executeCommand: async (id: string, ...args: any[]) => {
    mock.executed.push(id);
    return mock.commands.get(id)?.(...args);
  },
};

export const env = {
  remoteName: 'mock' as string | undefined,
  language: 'en',
  clipboard: {
    writeText: async (t: string) => {
      mock.clipboard = t;
    },
  },
  openExternal: async (u: Uri) => {
    mock.external.push(String(u.fsPath));
    return true;
  },
};

/** VS Code's SecretStorage, in memory. */
export function secretStorage() {
  const data = new Map<string, string>();
  return {
    get: async (k: string) => data.get(k),
    store: async (k: string, v: string) => void data.set(k, v),
    delete: async (k: string) => void data.delete(k),
  };
}

export function memento() {
  const data = new Map<string, unknown>();
  return {
    get: <T>(k: string, d?: T) => (data.has(k) ? (data.get(k) as T) : d),
    update: async (k: string, v: unknown) => void data.set(k, v),
    keys: () => [...data.keys()],
  };
}

/** A fake webview that records what the extension posts and lets the test send messages in. */
export function fakeWebview() {
  const receiver = new ViewReceiver();
  let handler: (m: any) => unknown = () => {};
  const posted: any[] = [];
  return {
    options: {},
    html: '',
    cspSource: 'vscode-resource:',
    asWebviewUri: (u: Uri) => u,
    // Real webviews serialise on post; keeping live references would let later mutations leak into old snapshots.
    postMessage: async (m: any) => {
      const frame = JSON.parse(JSON.stringify(m));
      if (frame.type === 'state' || frame.type === 'stateDelta') {
        const state = receiver.receive(frame);
        if (!state) throw new Error('Missing state frame in webview mock');
        posted.push({ type: 'state', state });
      } else posted.push(frame);
      return true;
    },
    onDidReceiveMessage: (fn: (m: any) => unknown) => {
      handler = fn;
      return new Disposable(() => {});
    },
    send: (m: any) => handler(m),
    posted,
  };
}

/** A fake side bar view around a fake webview, open until the test closes it. */
export function fakeView(webview = fakeWebview()) {
  const listeners = new Set<() => void>();
  const view = {
    webview,
    visible: true,
    setVisible(value: boolean) {
      view.visible = value;
      for (const fn of listeners) fn();
    },
    onDidChangeVisibility(fn: () => void) {
      listeners.add(fn);
      return new Disposable(() => listeners.delete(fn));
    },
    onDidDispose: (_fn: () => void) => new Disposable(() => {}),
  };
  return view;
}

/** A fake editor panel around a fake webview, as VS Code hands one to a panel serializer. */
export function fakePanel(viewColumn = 1) {
  const focusListeners = new Set<() => void>();
  const listeners: (() => void)[] = [];
  const panel = {
    webview: fakeWebview(),
    title: undefined as string | undefined,
    iconPath: undefined as unknown,
    active: false,
    visible: true,
    disposed: false,
    viewColumn,
    reveals: 0,
    reveal() { panel.reveals++; panel.setActive(true); },
    setActive(value: boolean) {
      if (value) {
        window.tabGroups.activeTabGroup.viewColumn = panel.viewColumn;
        for (const other of mock.panels) if (other !== panel && other.active) other.setActive(false);
      }
      panel.active = value;
      if (value) panel.visible = true;
      for (const fn of focusListeners) fn();
    },
    /** Another tab of its group goes over it, or it comes back without the focus. */
    setVisible(value: boolean) {
      panel.visible = value;
      if (!value) panel.active = false;
      for (const fn of focusListeners) fn();
    },
    onDidChangeViewState(fn: () => void) {
      focusListeners.add(fn);
      return new Disposable(() => focusListeners.delete(fn));
    },
    onDidDispose: (fn: () => void) => {
      listeners.push(fn);
      return new Disposable(() => {});
    },
    dispose() {
      if (panel.disposed) return;
      panel.disposed = true;
      for (const fn of listeners) fn();
    },
  };
  return panel;
}
export const extensions = { getExtension: (_id: string) => undefined };

export const QuickPickItemKind = { Separator: -1 };
export const ProgressLocation = { Notification: 15 };
