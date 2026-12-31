import { mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acquire, atomic } from './historyLock';

const PRIMARY = 'numbers.json';
const BACKUP = 'numbers.bak.json';
// A receipt, never a source of assignments. A fresh window must recognize the loss of both copies.
const RECEIPT = 'numbers.next';

type Book = { next: number; numbers: Record<string, number> };
type Snapshot = { book: Book; confirmed: number; synced: boolean };

// Match SharedHistory's IDs without making that module depend on the number book.
const valid = (id: string) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id);
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

function parse(text?: string): Book | undefined {
  if (!text) return;
  let book: Book;
  try { book = JSON.parse(text); } catch { return; }
  if (!positive(book?.next) || !book.numbers || typeof book.numbers !== 'object' || Array.isArray(book.numbers)) return;
  const seen = new Set<number>();
  for (const [id, n] of Object.entries(book.numbers)) {
    if (!valid(id) || !positive(n) || n >= book.next || seen.has(n)) return;
    seen.add(n);
  }
  return book;
}

function missing(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  return undefined;
}

/** A project's permanent ID-to-number assignments, including archived and deleted chats. */
export class ChatNumbers {
  private readonly dir: string;
  private readonly key: string;
  private readonly pending = new Map<string, Promise<number | undefined>>();
  private queue = Promise.resolve();
  private readonly known = new Map<string, number>();
  private readonly ids = new Map<number, string>();
  private tag?: string;
  private synced = false;
  private damaged = false;

  constructor(history: string, private readonly changed: () => void, private readonly waitMs = 3000) {
    this.dir = join(history, 'collab', 'v1');
    this.key = history + '/collab/numbers';
  }

  get broken(): boolean { return this.damaged; }

  get(id: string): number | undefined { return this.known.get(id); }

  id(number: number): string | undefined { return this.ids.get(number); }

  assign(id: string): Promise<number | undefined> {
    if (!valid(id)) return Promise.resolve(undefined);
    const prior = this.pending.get(id);
    if (prior) return prior;
    const task = this.queue.then(async () => {
      if (this.synced && this.known.has(id)) return this.known.get(id);
      const end = Date.now() + this.waitMs;
      let release = await acquire(this.key);
      while (!release) {
        const left = end - Date.now();
        if (left <= 0) return;
        await delay(Math.min(left, 10 + Math.floor(Math.random() * 31)));
        release = await acquire(this.key);
      }
      try { return await this.allocate(id); }
      finally { release(); }
    }).catch(() => undefined).finally(() => this.pending.delete(id));
    this.pending.set(id, task);
    this.queue = task.then(() => {});
    return task;
  }

  /** Report this read's reliability separately from the persistent corruption warning. */
  refresh(): Promise<boolean> {
    const task = this.queue.then(async () => {
      const tags = await Promise.all([PRIMARY, BACKUP, RECEIPT].map(async name => {
        const f = await stat(join(this.dir, name), { bigint: true }).catch(missing);
        return f && [f.ino, f.size, f.mtimeNs, f.ctimeNs].join('/');
      }));
      const tag = tags.join('|');
      if (tag !== this.tag) {
        this.publish(await this.snapshot());
        this.tag = tag;
      }
      return !this.damaged;
    }).catch(() => {
      // A busy file is not evidence of corruption. Retry even if the next stat looks unchanged.
      this.synced = false;
      this.tag = undefined;
      return false;
    });
    this.queue = task.then(() => {});
    return task;
  }

  private async snapshot(): Promise<Snapshot | undefined> {
    const read = (name: string) => readFile(join(this.dir, name), 'utf8').catch(missing);
    // Read the receipt first. A concurrent writer publishes it after replacing both copies.
    const receipt = await read(RECEIPT);
    const [main, backup] = await Promise.all([read(PRIMARY), read(BACKUP)]);
    const a = parse(main);
    const b = main === backup ? a : parse(backup);
    const best = a && (!b || a.next >= b.next) ? a : b;
    if (!best) {
      if (main !== undefined || backup !== undefined || receipt !== undefined || this.known.size) return;
      return { book: { next: 1, numbers: {} }, confirmed: 1, synced: false };
    }
    // On the very first write there is no receipt yet. A lone primary can reserve a number,
    // but a reader must not display it until the second copy exists or assign() repairs it.
    const committed = Number(receipt);
    const confirmed = positive(committed) ? committed : main === backup ? best.next : 1;
    // A valid but older surviving copy cannot safely issue a number already shown by another window.
    if (best.next < confirmed) return;
    for (const [id, n] of this.known) if (best.numbers[id] !== n) return;
    return { book: best, confirmed, synced: main === backup && committed === best.next };
  }

  private async allocate(id: string): Promise<number | undefined> {
    this.tag = undefined;
    this.synced = false;
    const state = await this.snapshot();
    if (!state) { this.publish(undefined); return; }
    const { book } = state;
    // IDs such as "constructor" and "__proto__" are legal history IDs.
    if (!Object.hasOwn(book.numbers, id)) {
      if (!Number.isSafeInteger(book.next + 1)) return;
      Object.defineProperty(book.numbers, id, { value: book.next++, enumerable: true });
      state.synced = false;
    }
    if (!state.synced) {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const data = JSON.stringify(book);
      await atomic(this.dir, PRIMARY, data);
      await atomic(this.dir, BACKUP, data);
      await atomic(this.dir, RECEIPT, String(book.next));
      state.confirmed = book.next;
      state.synced = true;
    }
    this.publish(state);
    return book.numbers[id];
  }

  private publish(state: Snapshot | undefined): void {
    const wasBroken = this.damaged;
    const size = this.known.size;
    this.damaged = !state;
    this.synced = !!state?.synced;
    if (state) {
      for (const [id, n] of Object.entries(state.book.numbers)) {
        if (n < state.confirmed) {
          this.known.set(id, n);
          this.ids.set(n, id);
        }
      }
    }
    if (wasBroken !== this.damaged || size !== this.known.size) this.changed();
  }
}
