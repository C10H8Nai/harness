import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function physical(path: string): string | undefined {
  try {
    const dir = realpathSync.native(path);
    if (statSync(dir).isDirectory()) return dir.replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
  } catch { /* Unresolvable roots use the existing workspace store. */ }
  return undefined;
}

export function supportsHistoryLock(platform = process.platform): boolean {
  return platform === 'win32' || platform === 'linux';
}

// The listener is the mutex. No client messages or filesystem timeouts can release it.
export async function acquire(key: string): Promise<(() => void) | undefined> {
  const name = 'harness-history-' + digest(key);
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : '\0' + name;
  if (!supportsHistoryLock()) throw new Error('Unsupported history lock');
  return new Promise((resolve, reject) => {
    const server = createServer((client) => client.destroy());
    server.once('error', (e: NodeJS.ErrnoException) => {
      server.close();
      if (e.code === 'EADDRINUSE') resolve(undefined);
      else reject(e);
    });
    server.listen(path, () => {
      server.unref();
      resolve(() => server.close());
    });
  });
}

export async function replaceFile(from: string, to: string, move = rename): Promise<void> {
  for (let i = 0; ; i++) {
    try { return await move(from, to); }
    catch (e) {
      if (i >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      await delay(15 * 2 ** i);
    }
  }
}

export async function atomic(dir: string, name: string, data: string): Promise<void> {
  const file = join(dir, '.' + randomUUID() + '.tmp');
  try {
    await writeFile(file, data, { flag: 'wx', mode: 0o600 });
    await replaceFile(file, join(dir, name));
  } finally { await unlink(file).catch(() => {}); }
}

export function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

// Keep child identities separate from the transcript. A crashed host may leave a running CLI.
const active = new AsyncLocalStorage<Writer>();
export function trackChild(child: ChildProcess): void {
  const writer = active.getStore();
  if (writer && child.pid && child.exitCode === null && child.signalCode === null) writer.track(child);
}

export class Writer {
  private closed = false;
  private readonly children = new Set<number>();
  private readonly work = new Set<Promise<unknown>>();
  constructor(private readonly marker: string, private readonly release: () => void) {
    this.record();
  }

  run<T>(fn: () => T): T { return active.run(this, fn); }

  // A second local command can arrive while the first is flushing its last save.
  async nested<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.run(fn);
    this.work.add(task);
    try { return await task; }
    finally { this.work.delete(task); }
  }

  async drain(): Promise<void> {
    while (this.work.size) await Promise.allSettled([...this.work]);
  }

  track(child: ChildProcess): void {
    const pid = child.pid!;
    if (this.closed || this.children.has(pid)) return;
    this.children.add(pid);
    this.record();
    child.once('exit', () => {
      this.children.delete(pid);
      if (!this.closed) {
        try { this.record(); } catch { /* A stale child is checked for liveness on recovery. */ }
      }
    });
  }

  private record(): void {
    writeFileSync(this.marker, JSON.stringify([process.pid, ...this.children]), { mode: 0o600 });
  }

  close(): void {
    // Leave no gap between dropping the in-process owner and releasing the OS lock.
    this.closed = true;
    try { unlinkSync(this.marker); }
    finally { this.release(); }
  }
}
