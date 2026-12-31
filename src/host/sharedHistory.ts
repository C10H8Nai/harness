import { watch, type FSWatcher } from 'node:fs';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chatToSave } from '../core/suggestion';
import { chatSpeakers } from '../core/chatRecord';
import type { AgentId, Conversation } from '../core/types';
import { acquire, alive, atomic, digest, physical, supportsHistoryLock, Writer } from './historyLock';

export interface HistoryEntry {
  id: string;
  title: string;
  updatedAt: number;
  name?: string;
  /** What members call the chat's work (P01S34 D3). */
  work?: string;
  pinned?: boolean;
  archived?: boolean;
  blank?: true;
  blocked?: 'busy' | 'conflict' | 'broken' | 'removed';
}

type RecordFile = { chat: Conversation; conflict?: boolean; imported?: string[] };
type Cached = { tag: string; version?: string; entry: HistoryEntry; speakers?: AgentId[] };
const valid = (id: string) => /^[a-zA-Z0-9_-]{1,160}$/.test(id);
const code = (e: unknown) => (e as NodeJS.ErrnoException).code;

function checkChat(c: Conversation, id: string): void {
  if (!valid(id) || c.id !== id || !Array.isArray(c.messages) || typeof c.title !== 'string'
    || !Number.isFinite(c.updatedAt) || !c.sessions || typeof c.sessions !== 'object'
    || c.messages.some((m) => !m || !Array.isArray(m.parts) || typeof m.id !== 'string')) throw new Error('Invalid chat');
}

export function summary(chat: Conversation): HistoryEntry {
  const { id, title, updatedAt, name, work, pinned, archived } = chat;
  return {
    id, title, updatedAt, ...(name && { name }), ...(work && { work: work.name }), ...(!chat.messages.length && { blank: true as const }),
    ...(pinned === true && { pinned }), ...(archived === true && { archived }),
  };
}

async function read(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8'); }
  catch (e) { if (code(e) !== 'ENOENT') throw e; }
}

// The profile path is only a namespace. Uninstalling the extension must not remove the transcripts.
export class SharedHistory {
  readonly dir: string;
  private readonly root: string;
  private readonly project: string;
  private cache = new Map<string, Cached>();
  private occupied = new Set<string>();
  private readonly owners = new Map<string, Writer>();
  private readonly bound = new WeakMap<Conversation, Writer>();
  private readonly versions = new WeakMap<Conversation, string>();
  private watcher?: FSWatcher;
  private timer?: NodeJS.Timeout;
  private poll?: NodeJS.Timeout;
  private chain = Promise.resolve();
  private disposed = false;
  private readonly issues = new Set<string>();
  private unavailable = false;
  private legacy?: string;
  private recovery?: Promise<void>;

  constructor(readonly cwd: string, profile: string, private readonly changed: () => void,
    base = join(homedir(), '.harness', 'history')) {
    this.root = join(base, digest(profile));
    this.project = digest(cwd);
    this.dir = join(this.root, this.project);
  }

  static local(path: string | undefined, profile: string, changed: () => void, base?: string): SharedHistory | undefined {
    const cwd = supportsHistoryLock() && path && physical(path);
    return cwd ? new SharedHistory(cwd, profile, changed, base) : undefined;
  }

  get problem(): boolean {
    return this.unavailable || this.issues.size > 0 || [...this.cache.values()].some((x) => x.entry.blocked === 'broken');
  }

  async init(legacy?: string): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      if (await this.bind(join(this.dir, 'project'), this.cwd) !== this.cwd) throw new Error('Project identity mismatch');
      this.unavailable = false;
      if (legacy) await this.importFrom(legacy);
      await this.refresh();
      if (this.disposed) return;
      try {
        this.watcher = watch(this.dir, { persistent: false }, (_, name) => {
          if (name?.endsWith('.tmp') || this.timer) return;
          this.timer = setTimeout(() => { this.timer = undefined; void this.refresh(); }, 75);
        });
        this.watcher.on('error', () => { this.watcher?.close(); this.watcher = undefined; void this.refresh(); });
      } catch { this.poll = setTimeout(() => void this.refresh(), 1500).unref(); }
    } catch {
      this.unavailable = true;
      this.legacy = legacy;
    }
  }

  // Retry a failed startup only on demand. Concurrent menus must not install duplicate watchers.
  async refreshForMenu(): Promise<boolean> {
    if (this.unavailable && !this.disposed) {
      this.recovery ??= this.init(this.legacy).finally(() => { this.recovery = undefined; });
    }
    await (this.recovery ?? this.refresh());
    // A broken transcript only removes that row. A failed scan leaves the whole cache stale.
    return !this.disposed && !this.unavailable && !this.issues.has('scan');
  }

  // Create once, even when two new extension hosts start together.
  private async bind(path: string, value: string): Promise<string> {
    try { await writeFile(path, value, { flag: 'wx', mode: 0o600 }); return value; }
    catch (e) { if (code(e) !== 'EEXIST') throw e; }
    for (let i = 0; i < 5; i++) {
      const saved = await read(path);
      if (saved) return saved;
      await delay(30);
    }
    throw new Error('Missing project identity');
  }

  private async importFrom(legacy: string): Promise<void> {
    let files: string[];
    try { files = await readdir(legacy); }
    catch (e) { if (code(e) !== 'ENOENT') this.issues.add('legacy'); return; }
    const source = digest(physical(legacy) ?? legacy);
    if (await this.bind(join(this.root, 'source-' + source), this.project) !== this.project) return;
    for (const file of files) {
      if (!file.endsWith('.json') || !valid(file.slice(0, -5))) continue;
      const id = file.slice(0, -5);
      try {
        const chat: Conversation = JSON.parse(await readFile(join(legacy, file), 'utf8'));
        checkChat(chat, id);
        if (!chat.messages.length && !summary(chat).name) continue;
        const hash = digest(JSON.stringify(chat));
        const receipt = join(this.dir, id + '.' + source + '.' + hash + '.imported');
        if (await read(receipt) !== undefined || await this.deleted(id)) continue;
        const done = await this.lock(id, async () => {
          if (await this.deleted(id)) return;
          const old = await this.record(id);
          if (!old) {
            await this.persist({ chat, imported: [hash] });
          } else if (!old.imported?.includes(hash) && digest(JSON.stringify(old.chat)) !== hash) {
            const copy = 'conflict-' + digest(id + hash);
            if (!await this.record(copy)) await this.persist({ chat: { ...chat, id: copy }, conflict: true });
            if (!await this.record(copy)) throw new Error('Missing conflict copy');
          }
          if (!await this.record(id)) throw new Error('Import verification failed');
          await writeFile(receipt, '', { mode: 0o600 });
        });
        if (!done) this.issues.add(file);
      } catch { this.issues.add(file); }
    }
  }

  private async deleted(id: string): Promise<boolean> {
    return await read(join(this.dir, id + '.deleted')) !== undefined;
  }

  private async record(id: string): Promise<RecordFile | undefined> {
    if (!valid(id)) throw new Error('Invalid history ID');
    const data = await read(join(this.dir, id + '.json'));
    if (!data) {
      if (data === '') throw new Error('Empty history file');
      return;
    }
    const r: RecordFile = JSON.parse(data);
    checkChat(r.chat, id);
    this.versions.set(r.chat, digest(data));
    return r;
  }

  private async persist(r: RecordFile): Promise<void> {
    await atomic(this.dir, r.chat.id + '.json', JSON.stringify(r));
  }

  private async active(id: string): Promise<boolean> {
    const marker = await read(join(this.dir, id + '.active'));
    if (marker === undefined) return false;
    try {
      const pids: number[] = JSON.parse(marker);
      return !Array.isArray(pids) || !pids.length || pids.some(alive);
    } catch { return true; }
  }

  holds(chat: Conversation): boolean {
    return this.owns(chat.id) && this.bound.get(chat) === this.owners.get(chat.id);
  }

  nested<T>(chat: Conversation, fn: () => Promise<T>): Promise<T> {
    if (!this.holds(chat)) throw new Error('History ownership changed');
    return this.owners.get(chat.id)!.nested(fn);
  }

  owns(id: string): boolean { return this.owners.has(id); }

  reason(id: string): HistoryEntry['blocked'] {
    if (this.unavailable || !valid(id)) return 'broken';
    if (this.owns(id)) return;
    return this.cache.get(id)?.entry.blocked ?? (this.occupied.has(id) ? 'busy' : undefined);
  }

  // Not part of HistoryEntry: this information must never be added to the phone's index.
  speakers(id: string): readonly AgentId[] { return this.cache.get(id)?.speakers ?? []; }

  entry(id: string): Readonly<HistoryEntry> | undefined { return this.cache.get(id)?.entry; }

  async writing(id: string): Promise<boolean> { return this.owns(id) || await this.active(id); }

  version(id: string): string | undefined { return this.cache.get(id)?.version; }

  entries(): HistoryEntry[] {
    return Array.from(this.cache, ([id, { entry }]) => ({ ...entry, blocked: this.reason(id) }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async load(id: string): Promise<Conversation | undefined> {
    if (this.unavailable || !valid(id) || await this.deleted(id)) return;
    return (await this.record(id))?.chat;
  }

  missing(chat: Conversation): boolean {
    return !this.owns(chat.id) && this.versions.has(chat) && !this.cache.has(chat.id);
  }

  async newer(chat: Conversation): Promise<Conversation | undefined> {
    const version = this.cache.get(chat.id)?.version;
    if (!version || version === this.versions.get(chat)) return;
    const latest = await this.load(chat.id);
    return latest && this.versions.get(chat) !== this.versions.get(latest) ? latest : undefined;
  }

  // A watcher is a hint. Reconcile again on focus and whenever the history menu opens.
  refresh(): Promise<void> {
    this.chain = this.chain.then(async () => {
      if (this.disposed || this.unavailable) return;
      const files = await readdir(this.dir);
      const deleted = new Set(files.filter((f) => f.endsWith('.deleted')).map((f) => f.slice(0, -8)));
      const cache = new Map<string, Cached>();
      const occupied = new Set<string>();
      let dirty = false;
      for (const name of files) {
        if (name.endsWith('.active')) {
          const id = name.slice(0, -7);
          if (valid(id) && !this.owns(id) && await this.active(id)) occupied.add(id);
          continue;
        }
        if (!name.endsWith('.json')) continue;
        const id = name.slice(0, -5);
        if (!valid(id) || deleted.has(id)) continue;
        try {
          const info = await stat(join(this.dir, name), { bigint: true });
          const tag = [info.ino, info.mtimeNs, info.size].join('/');
          const prev = this.cache.get(id);
          if (prev?.tag === tag) { cache.set(id, prev); continue; }
          const r = await this.record(id);
          if (!r) continue;
          cache.set(id, {
            tag, version: this.versions.get(r.chat), speakers: chatSpeakers(r.chat),
            entry: { ...summary(r.chat), ...(r.conflict && { blocked: 'conflict' }) },
          });
          dirty = true;
        } catch {
          cache.set(id, { tag: '', entry: { id, title: id, updatedAt: 0, blocked: 'broken' } });
          dirty = true;
        }
      }
      dirty ||= cache.size !== this.cache.size || occupied.size !== this.occupied.size || [...occupied].some((id) => !this.occupied.has(id));
      this.issues.delete('scan');
      this.cache = cache;
      this.occupied = occupied;
      clearTimeout(this.poll);
      if ((occupied.size || !this.watcher) && !this.disposed) this.poll = setTimeout(() => void this.refresh(), 1500).unref();
      if (dirty && !this.disposed) this.changed();
    }).catch(() => { this.issues.add('scan'); if (!this.disposed) this.changed(); });
    return this.chain;
  }

  private async lock(id: string, action: () => Promise<void>): Promise<boolean> {
    if (this.disposed || this.unavailable || !valid(id)) return false;
    const release = await acquire(this.dir + '/' + id);
    if (!release) { await this.refresh(); return false; }
    let owner: Writer | undefined;
    try {
      if (this.disposed || await this.active(id)) return false;
      if (await read(join(this.dir, 'project')) !== this.cwd) throw new Error('Project identity changed');
      owner = new Writer(join(this.dir, id + '.active'), release);
      this.owners.set(id, owner);
      this.occupied.delete(id);
      try { await owner.run(action); }
      finally { await owner.drain(); }
      return true;
    } finally {
      if (owner) {
        this.owners.delete(id);
        owner.close();
      } else release();
    }
  }

  async use(chat: Conversation, start: (latest: Conversation) => Promise<void>): Promise<boolean> {
    let started = false;
    await this.lock(chat.id, async () => {
      if (await this.deleted(chat.id)) return;
      const prior = await this.record(chat.id);
      if (prior?.conflict || (!prior && this.versions.has(chat))) return;
      const current = prior && this.versions.get(chat) !== this.versions.get(prior.chat) ? prior.chat : chat;
      this.bound.set(current, this.owners.get(chat.id)!);
      started = true;
      await start(current);
    });
    await this.refresh();
    return started;
  }

  // Capture the lease at enqueue time. A later writer of the same ID cannot revive a stale callback.
  prepare(chat: Conversation): (() => Promise<void>) | undefined {
    const owner = this.owners.get(chat.id);
    if (!owner || !this.holds(chat)) return;
    const frozen = JSON.stringify(chatToSave(chat));
    return async () => {
      const old = await this.record(chat.id);
      if (owner !== this.owners.get(chat.id) || old?.conflict || await this.deleted(chat.id)) throw new Error('History ownership changed');
      const meta = old?.imported ? ',"imported":' + JSON.stringify(old.imported) : '';
      const value = '{"chat":' + frozen + meta + '}';
      await atomic(this.dir, chat.id + '.json', value);
      this.versions.set(chat, digest(value));
    };
  }

  async remove(id: string): Promise<boolean> {
    const remove = async () => {
      const record = await this.record(id);
      if (record?.conflict) throw new Error('Read-only history');
      await atomic(this.dir, id + '.deleted', '');
      await unlink(join(this.dir, id + '.json')).catch((e) => { if (code(e) !== 'ENOENT') throw e; });
    };
    if (this.owns(id)) await remove();
    else if (!await this.lock(id, remove)) return false;
    await this.refresh();
    return true;
  }

  dispose(): void {
    this.disposed = true;
    this.watcher?.close();
    clearTimeout(this.timer);
    clearTimeout(this.poll);
  }
}
