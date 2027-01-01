import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { acquire, atomic } from './historyLock';

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';

/** One OS lease per window. No polling: a reader can distinguish a crash from an idle editor. */
export class OpenChats {
  readonly id = randomUUID();
  private readonly dir: string;
  private readonly lease: Promise<(() => void) | undefined>;
  private last = '';
  private pending = Promise.resolve();
  private closed = false;

  constructor(private readonly history: string) {
    this.dir = join(history, 'collab', 'v1', 'windows');
    this.lease = acquire(this.key(this.id)).catch(() => undefined);
  }

  private key(id: string): string { return this.history + '/collab/windows/' + id; }

  /** Coalesce identical sets before queuing any disk work, including while a write is in flight. */
  update(ids: string[], tabs: string[] = []): Promise<void> {
    if (this.closed) return this.pending;
    const key = ids.length || tabs.length ? JSON.stringify({ v: 1, jobs: 1, tabs: [...new Set(tabs)].sort(), pid: process.pid, chats: [...new Set(ids)].sort() }) : '';
    if (key === this.last) return this.pending;
    this.last = key;
    this.pending = this.pending.then(async () => {
      if (!await this.lease) return;
      if (!key) return this.remove();
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await atomic(this.dir, this.id + '.json', key);
    }).catch(() => {
      // A failed publish must not leave the previous page advertised as open.
      return this.remove();
    });
    return this.pending;
  }

  private async remove(): Promise<void> {
    await unlink(join(this.dir, this.id + '.json')).catch(() => {});
  }

  /** Undefined means no reliable snapshot this turn. A malformed file cannot supply chat IDs. */
  async read(): Promise<Set<string> | undefined> {
    const all = await this.windows();
    return all && new Set(all.flatMap(w => w.chats));
  }

  async alive(id: string): Promise<boolean> {
    if (id === this.id) return !this.closed && !!await this.lease;
    const free = await acquire(this.key(id));
    free?.();
    return !free;
  }

  async windows() {
    await this.pending;
    const ids: { id: string; mine: boolean; chats: string[]; tabs: string[]; jobs: boolean }[] = [];
    let files: string[];
    try { files = await readdir(this.dir); }
    catch (e) { return missing(e) ? ids : undefined; }
    for (const file of files) {
      if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
      const id = file.slice(0, -5);
      const path = join(this.dir, file);
      try {
        if (id !== this.id) {
          const release = await acquire(this.key(id));
          if (release) {
            try { await unlink(path); } finally { release(); }
            continue;
          }
        }
        const item = JSON.parse(await readFile(path, 'utf8'));
        if (item?.v !== 1 || !Array.isArray(item.chats)) continue;
        ids.push({ id, mine: id === this.id, chats: item.chats.filter((c: unknown) => typeof c === 'string'), jobs: item.jobs === 1,
          tabs: Array.isArray(item.tabs) ? item.tabs.filter((s: unknown) => typeof s === 'string') : [] });
      } catch (e) {
        // Another reader or a closing window may already have removed this entry.
        if (!missing(e) && !(e instanceof SyntaxError)) return;
      }
    }
    return ids;
  }

  dispose(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.pending = this.pending.then(async () => {
        const release = await this.lease;
        if (!release) return;
        try { await this.remove(); } finally { release(); }
      });
    }
    return this.pending;
  }
}
