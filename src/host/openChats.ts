import { randomUUID } from 'node:crypto';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acquire, atomic } from './historyLock';
import type { ChatStop } from '../protocol';

type Receiver = (chat: string) => ((at: number) => Promise<ChatStop>) | undefined;

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';

/** One OS lease per window. No polling: a reader can distinguish a crash from an idle editor. */
export class OpenChats {
  readonly id = randomUUID();
  private readonly dir: string;
  private readonly asks: string;
  private readonly asked = new Set<string>();
  private watcher?: FSWatcher;
  private readonly lease: Promise<(() => void) | undefined>;
  private last = '';
  private pending = Promise.resolve();
  private closed = false;

  /** `place` is the folder or workspace VS Code finds this window by. */
  constructor(private readonly history: string, private readonly place?: string) {
    this.dir = join(history, 'collab', 'v1', 'windows');
    this.asks = join(history, 'collab', 'v1', 'show');
    this.lease = acquire(this.key(this.id)).catch(() => undefined);
  }

  private key(id: string): string { return this.history + '/collab/windows/' + id; }

  /** Coalesce identical sets before queuing any disk work, including while a write is in flight. */
  update(ids: string[], tabs: string[] = []): Promise<void> {
    if (this.closed) return this.pending;
    const key = ids.length || tabs.length ? JSON.stringify({ v: 1, jobs: 1, place: this.place, tabs: [...new Set(tabs)].sort(), pid: process.pid, chats: [...new Set(ids)].sort() }) : '';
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
    const ids: { id: string; mine: boolean; chats: string[]; tabs: string[]; jobs: boolean; place?: string }[] = [];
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
          ...(typeof item.place === 'string' && { place: item.place }),
          tabs: Array.isArray(item.tabs) ? item.tabs.filter((s: unknown) => typeof s === 'string') : [] });
      } catch (e) {
        // Another reader or a closing window may already have removed this entry.
        if (!missing(e) && !(e instanceof SyntaxError)) return;
      }
    }
    return ids;
  }

  /** Brings up the chats other windows ask this one for. */
  async listen(show: (chat: string) => Promise<boolean>, receive?: Receiver): Promise<void> {
    await mkdir(this.asks, { recursive: true, mode: 0o700 });
    if (this.closed) return;
    this.watcher = watch(this.asks, { persistent: false }, (_, name) => void (name && this.take(name, show, receive)));
    this.watcher.on('error', () => {});
  }

  /** A request is deleted once its chat is up, which is the answer. Left alone, the window that asked says so. */
  private async take(name: string, show: (chat: string) => Promise<boolean>, receive?: Receiver): Promise<void> {
    const stop = receive && /^stop\.[a-f0-9-]{36}\.json$/.test(name);
    if (this.closed || (!stop && !name.startsWith(this.id + '.')) || this.asked.has(name)) return;
    this.asked.add(name);
    try {
      const path = join(this.asks, name);
      const ask = JSON.parse(await readFile(path, 'utf8'));
      if (ask?.v !== 1 || typeof ask.chat !== 'string') return;
      if (!stop) {
        if (await show(ask.chat)) await unlink(path);
        return;
      }
      const accept = receive(ask.chat);
      if (!accept || !Number.isSafeInteger(ask.at) || ask.at > Date.now()) return;
      // Unlink is the claim. If the sender got there first, never stop a late reader's work.
      await unlink(path);
      const result = await accept(ask.at);
      if (result === 'stopped' || result === 'newer')
        await atomic(this.asks, name.slice(0, -5) + '.result.json', JSON.stringify(result));
    } catch {
      // Deleting it raises one more event, and the window that asked may have given up.
    } finally { this.asked.delete(name); }
  }

  /** Has another window bring up a chat. False when it doesn't in time: an older Harness, or one that hangs. */
  async show(window: string, chat: string, ms = 2000): Promise<boolean> {
    const name = window + '.' + randomUUID() + '.json';
    const path = join(this.asks, name);
    try {
      await mkdir(this.asks, { recursive: true, mode: 0o700 });
      await atomic(this.asks, name, JSON.stringify({ v: 1, chat }));
      for (const end = Date.now() + ms; Date.now() < end;) {
        await delay(50);
        if (!existsSync(path)) return true;
      }
      await unlink(path);
      return false;
    } catch (e) { return missing(e); }
  }

  /** Poll only while a button press is outstanding. Receipt is not proof of CLI exit. */
  async stop(chat: string, at: number, receipt = 2000, completion = 10000): Promise<ChatStop> {
    const key = 'stop.' + randomUUID();
    const path = join(this.asks, key + '.json');
    const answer = join(this.asks, key + '.result.json');
    await mkdir(this.asks, { recursive: true, mode: 0o700 });
    await atomic(this.asks, key + '.json', JSON.stringify({ v: 1, chat, at }));
    const until = Date.now() + receipt;
    while (existsSync(path) && Date.now() < until) await delay(40);
    try {
      await unlink(path);
      return 'unresponsive';
    } catch (e) {
      if (!missing(e)) throw e;
    }
    const end = Date.now() + completion;
    while (!existsSync(answer) && Date.now() < end) await delay(40);
    if (!existsSync(answer)) return 'pending';
    const result = JSON.parse(await readFile(answer, 'utf8'));
    await unlink(answer);
    return result === 'stopped' || result === 'newer' ? result : 'pending';
  }

  dispose(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.watcher?.close();
      this.pending = this.pending.then(async () => {
        const release = await this.lease;
        if (!release) return;
        try { await this.remove(); } finally { release(); }
      });
    }
    return this.pending;
  }
}
