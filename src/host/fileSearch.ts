import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import * as vscode from 'vscode';
import { namedFiles, pathKey, plainRef, touches } from '../core/fileRefs';
import type { ChatMessage } from '../core/types';

/** Pictures that scroll into view together wait this long for each other, so that one search finds them all. */
const GATHER_MS = 200;
const MAX_FOUND = 10_000;

interface Batch {
  /** Who waits for each path. */
  refs: Map<string, Set<(files: string[]) => void>>;
  stop: vscode.CancellationTokenSource;
  click?: boolean;
  /** A file came or went meanwhile: what it finds is told, not kept. */
  stale?: boolean;
}

/**
 * Finds files by the end of their path in the whole project (P01S33 D3). It takes seconds in a large one, so only one
 * search runs at a time, those that wait go together, and what was found is kept until a file or folder comes or goes.
 */
export class FileSearch implements vscode.Disposable {
  private readonly found = new Map<string, string[]>();
  private running?: Batch;
  private next?: Batch;
  private timer?: NodeJS.Timeout;
  private watcher?: vscode.Disposable;
  /** Counts what was added to the project, for what a chat has named. */
  private changes = 0;

  constructor(private readonly onError: (e: unknown) => void) {}

  /** The files a path stands for as far as a chat tells, without a search. */
  named(file: string, cwd: string, messages: readonly ChatMessage[]): Promise<string[]> {
    this.watcher ??= this.watch();
    return namedFiles(file, cwd, messages, this.changes);
  }

  /** `click`: the user waits for it and can cancel, and a file not found before is looked for again. */
  async find(file: string, click?: vscode.CancellationToken): Promise<string[]> {
    const ref = plainRef(file);
    if (ref.split('/').includes('..')) return [];
    const kept = this.found.get(ref);
    if (kept?.length ? await allThere(kept) : kept && !click) return kept!;
    this.found.delete(ref);
    this.watcher ??= this.watch();
    const { running } = this;
    // A search for pictures looks in one folder only, which may not be enough for a click.
    const covers = (b: Batch) => b.refs.has(ref) && !b.stale && (!click || b.click || (vscode.workspace.workspaceFolders?.length ?? 0) < 2);
    const batch: Batch = running && covers(running) ? running : (this.next ??= { refs: new Map(), stop: new vscode.CancellationTokenSource() });
    if (click) batch.click = true;
    return new Promise((resolve) => {
      const waiting = batch.refs.get(ref) ?? new Set();
      batch.refs.set(ref, waiting.add(resolve));
      click?.onCancellationRequested(() => {
        resolve([]);
        waiting.delete(resolve);
        if (waiting.size) return;
        batch.refs.delete(ref);
        if (batch.refs.size) return;
        // One that hasn't started must not be there for the next click to join.
        if (batch === this.next) this.next = undefined;
        else batch.stop.cancel();
      });
      if (this.running) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.run(), click ? 0 : GATHER_MS);
    });
  }

  private async run(): Promise<void> {
    const batch = this.next;
    this.next = undefined;
    if (!batch?.refs.size) return;
    this.running = batch;
    let uris: vscode.Uri[] | undefined;
    try {
      const glob = endingIn([...batch.refs.keys()]);
      const folder = vscode.workspace.workspaceFolders?.[0];
      // Nobody asked for the pictures: other folders of the workspace, maybe on a share, are for clicks only.
      const where = batch.click || !folder ? glob : new vscode.RelativePattern(folder, glob);
      uris = await vscode.workspace.findFiles(where, '**/node_modules/**', MAX_FOUND, batch.stop.token);
    } catch (e) {
      this.onError(e);
    }
    this.running = undefined;
    const paths = (uris ?? []).map((uri) => uri.fsPath).sort((a, b) => a.length - b.length || a.localeCompare(b));
    for (const [ref, waiting] of batch.refs) {
      const files = paths.filter((path) => pathKey(path).endsWith(`/${pathKey(ref)}`));
      if (uris && !batch.stale) this.found.set(ref, files);
      for (const resolve of waiting) resolve(files);
    }
    if (this.next) void this.run();
  }

  private watch(): vscode.Disposable {
    const watcher = vscode.workspace.createFileSystemWatcher('**/*', false, true, false);
    const changed = (uri: vscode.Uri) => {
      const name = basename(uri.fsPath);
      for (const ref of this.found.keys()) if (touches(name, ref)) this.found.delete(ref);
      if (this.running && [...this.running.refs.keys()].some((ref) => touches(name, ref))) this.running.stale = true;
    };
    watcher.onDidCreate((uri) => {
      this.changes++;
      changed(uri);
    });
    watcher.onDidDelete(changed);
    const folders = vscode.workspace.onDidChangeWorkspaceFolders(() => {
      this.changes++;
      this.found.clear();
    });
    return vscode.Disposable.from(watcher, folders);
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.running?.stop.cancel();
    this.watcher?.dispose();
  }
}

/** A glob for any of these path ends. Brackets keep the characters that would mean something in a glob as they are. */
export function endingIn(refs: string[]): string {
  const plain = refs.map((ref) => ref.replace(/[[\]{}*?,]/g, '[$&]'));
  return plain.length === 1 ? `**/${plain[0]}` : `**/{${plain.join(',')}}`;
}

async function allThere(files: string[]): Promise<boolean> {
  return (await Promise.all(files.map((file) => stat(file).then(() => true, () => false)))).every(Boolean);
}
