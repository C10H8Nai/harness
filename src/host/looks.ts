import { type FSWatcher, mkdirSync, readFileSync, renameSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setLooks, type AgentLook, type Looks } from '../core/appearance';
import type { AgentId } from '../core/types';

const FILE = 'looks.json';

/**
 * The CEO's looks for the agents, in one file every VS Code window shares. A change is applied to what is on
 * disk at that moment, so two windows editing different agents or fields don't undo each other, and every
 * window picks up the file when another one writes it.
 */
export class LookStore {
  private readonly file: string;
  private readonly watcher?: FSWatcher;
  private reloadTimer?: NodeJS.Timeout;
  private raw = '';
  looks: Looks = {};

  constructor(
    dir: string,
    /** Looks kept before the file existed. */
    legacy: Looks | undefined,
    private readonly onChange: () => void,
  ) {
    this.file = join(dir, FILE);
    mkdirSync(dir, { recursive: true });
    if (!this.read() && legacy && Object.keys(legacy).length) this.write(legacy);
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
      return false; // half-written by another window: the next event brings the whole file
    }
    this.raw = raw;
    setLooks(this.looks);
    return true;
  }

  private write(next: Looks): void {
    const raw = JSON.stringify(next, null, 2);
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, raw);
    renameSync(tmp, this.file);
    this.raw = raw;
    this.looks = next;
    setLooks(next);
  }

  /** Changes one agent's look on top of the latest file; `fn` also gets every look, to check names against. */
  update(agent: AgentId, fn: (look: AgentLook, all: Looks) => AgentLook): AgentLook {
    this.read();
    const next = fn(this.looks[agent] ?? {}, this.looks);
    this.write({ ...this.looks, [agent]: next });
    return next;
  }

  dispose(): void {
    clearTimeout(this.reloadTimer);
    this.watcher?.close();
  }
}
