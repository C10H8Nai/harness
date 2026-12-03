import { type FSWatcher, mkdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setLooks, type AgentLook, type Looks } from '../core/appearance';
import type { AgentId } from '../core/types';

const FILE = 'looks.json';
/** A lock this old was left by a window that died while saving. */
const LOCK_STALE_MS = 5_000;
const LOCK_GIVE_UP_MS = 10_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The CEO's looks for the agents, in one file every VS Code window shares. Each change holds a lock across
 * reading the file, applying the change and writing it back, so windows saving at the same moment keep each
 * other's changes; every window picks up the file when another one writes it.
 */
export class LookStore {
  private readonly file: string;
  private readonly lockDir: string;
  private readonly watcher?: FSWatcher;
  private reloadTimer?: NodeJS.Timeout;
  /** This window's changes, in the order the CEO made them. */
  private queue: Promise<unknown> = Promise.resolve();
  private raw = '';
  looks: Looks = {};

  constructor(
    dir: string,
    /** Looks kept before the file existed. */
    legacy: Looks | undefined,
    private readonly onChange: () => void,
  ) {
    this.file = join(dir, FILE);
    this.lockDir = join(dir, `${FILE}.lock`);
    mkdirSync(dir, { recursive: true });
    if (!this.read() && legacy && Object.keys(legacy).length) {
      void this.locked(() => (this.read() ? undefined : this.write(legacy))).then(this.onChange, () => undefined);
    }
    try {
      this.watcher = watch(dir, (_event, name) => {
        if (name && name !== FILE) return;
        clearTimeout(this.reloadTimer);
        this.reloadTimer = setTimeout(() => this.read() && this.onChange(), 50);
      });
      this.watcher.unref();
    } catch {
      // No watching (unusual file systems): other windows' changes show after a reload.
    }
  }

  /** Changes one agent's look on top of the latest file; `fn` also gets every look, to check names against. */
  update(agent: AgentId, fn: (look: AgentLook, all: Looks) => AgentLook): Promise<AgentLook> {
    return this.locked(async () => {
      this.read();
      const next = fn(this.looks[agent] ?? {}, this.looks);
      await this.write({ ...this.looks, [agent]: next });
      return next;
    });
  }

  /** Runs `fn` after this window's earlier changes, holding the lock other windows also take. */
  private locked<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      await this.lock();
      try {
        return await fn();
      } finally {
        rmSync(this.lockDir, { recursive: true, force: true });
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** A directory as the lock: creating one is atomic across processes. */
  private async lock(): Promise<void> {
    const start = Date.now();
    for (;;) {
      try {
        mkdirSync(this.lockDir);
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      try {
        if (Date.now() - statSync(this.lockDir).mtimeMs > LOCK_STALE_MS) rmSync(this.lockDir, { recursive: true, force: true });
      } catch {
        // released meanwhile
      }
      if (Date.now() - start > LOCK_GIVE_UP_MS) throw new Error(`${this.lockDir} is held by another window`);
      await sleep(5 + Math.random() * 15);
    }
  }

  /** Re-reads the file; true when it changed. */
  private read(): boolean {
    let raw = '';
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch {
      return false;
    }
    if (raw === this.raw) return false;
    try {
      const parsed = JSON.parse(raw);
      this.looks = parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return false; // caught mid-write: the next event brings the whole file
    }
    this.raw = raw;
    setLooks(this.looks);
    return true;
  }

  private async write(next: Looks): Promise<void> {
    const raw = JSON.stringify(next, null, 2);
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, raw);
    // Windows refuses the rename while another window is reading the file: wait for it.
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, this.file);
        break;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (attempt >= 50 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
          rmSync(tmp, { force: true });
          throw e;
        }
        await sleep(10);
      }
    }
    this.raw = raw;
    this.looks = next;
    setLooks(next);
  }

  dispose(): void {
    clearTimeout(this.reloadTimer);
    this.watcher?.close();
  }
}
