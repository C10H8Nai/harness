import { watch, type FSWatcher } from 'node:fs';
import { mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isJob, step } from '../core/jobs';
import type { Job, JobTurnNote } from '../core/types';
import { acquire, atomic, digest, replaceFile } from './historyLock';

export const jobId = (from: string, message: string, to: string, ask = false) =>
  digest(JSON.stringify(ask ? [from, message, to, 'ask'] : [from, message, to]));
const file = /^[a-f0-9]{64}\.json$/;
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';

export class JobFiles {
  private readonly root: string;
  private readonly live: string;
  private readonly closed: string;
  private watcher?: FSWatcher;
  private timer?: NodeJS.Timeout;
  private dead = false;
  readonly ready: Promise<void>;

  constructor(dir: string, private readonly changed: () => void, private readonly warn: (message: string) => void) {
    this.root = dir + '/collab/jobs/';
    this.live = join(dir, 'collab', 'v1', 'jobs');
    this.closed = this.live + '-closed';
    this.ready = this.init();
  }

  private async init() {
    for (const dir of [this.live, this.closed]) await mkdir(dir, { recursive: true, mode: 0o700 });
    if (this.dead) return;
    this.timer = setInterval(this.changed, 5000).unref();
    try {
      this.watcher = watch(this.live, { persistent: false }, this.changed);
      this.watcher.on('error', () => this.warn('Job watcher unavailable'));
    } catch { this.warn('Job watcher unavailable'); }
    for (const name of await readdir(this.closed)) {
      if (!file.test(name)) continue;
      const j = await this.load(this.closed, name);
      if (j?.ended && Date.now() - j.ended > 7 * 86400000) await unlink(join(this.closed, name)).catch(() => {});
    }
  }

  dispose() {
    this.dead = true;
    clearInterval(this.timer);
    this.watcher?.close();
  }

  private async load(dir: string, name: string, creating = false): Promise<Job | undefined> {
    if (!file.test(name)) throw new Error('Invalid job ID');
    let raw: string;
    try { raw = await readFile(join(dir, name), 'utf8'); }
    catch (e) { if (missing(e)) return; throw e; }
    let incompatible = false;
    try {
      const j: unknown = JSON.parse(raw);
      incompatible = !!j && typeof j === 'object' && 'v' in j && j.v !== 1;
      if (isJob(j) && j.id + '.json' === name && jobId(j.from.chat, j.from.message, j.to.chat, j.kind === 'ask') === j.id) return j;
    } catch { /* Never log untrusted file contents. */ }
    if (!incompatible) this.warn('Ignoring invalid job file');
    // Never replace another version or destroy evidence of a failed write.
    if (creating) throw new Error('Unreadable job file');
  }

  async read(id: string) {
    await this.ready;
    return await this.load(this.live, id + '.json') ?? this.load(this.closed, id + '.json');
  }

  async list(): Promise<Job[]> {
    await this.ready;
    const result: Job[] = [];
    for (const name of await readdir(this.live)) {
      if (!file.test(name)) continue;
      const job = await this.load(this.live, name);
      if (job) result.push(job);
    }
    return result.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  }

  private async locked<T>(key: string, work: () => Promise<T>): Promise<T> {
    await this.ready;
    const until = Date.now() + 3000;
    do {
      const release = await acquire(this.root + key);
      if (release) {
        try { return await work(); } finally { release(); }
      }
      await delay(15);
    } while (Date.now() < until);
    throw new Error('Job file busy');
  }

  source<T>(chat: string, message: string, work: () => Promise<T>) {
    return this.locked('from/' + chat + '/' + message, work);
  }

  run(id: string, part: 'run' | 'own' = 'run') { return acquire(this.root + id + '/' + part); }

  create(j: Job) {
    return this.locked(j.id, async () => {
      const name = j.id + '.json';
      const prev = await this.load(this.live, name, true) ?? await this.load(this.closed, name, true);
      if (prev) return prev;
      if (!isJob(j) || jobId(j.from.chat, j.from.message, j.to.chat, j.kind === 'ask') !== j.id || j.state !== 'sent' && j.state !== 'draft') throw new Error('Invalid job');
      await atomic(this.live, j.id + '.json', JSON.stringify(j));
      this.changed();
      return j;
    });
  }

  change(id: string, edit: (j: Job) => Job | undefined | Promise<Job | undefined>) {
    return this.locked(id, async () => {
      const j = await this.load(this.live, id + '.json');
      if (!j || j.end) return;
      const rev = j.rev;
      const next = await edit(j);
      if (!next) return;
      next.rev = rev + 1;
      if (!isJob(next) || next.id !== id) throw new Error('Invalid transition');
      await atomic(this.live, id + '.json', JSON.stringify(next));
      this.changed();
      return next;
    });
  }

  begin(id: string, turn: JobTurnNote, team?: boolean, rev?: number, before?: JobTurnNote['role'], jobs?: string[]) {
    return this.change(id, j => rev !== undefined && rev !== j.rev ? undefined : step(j, { type: 'begin', turn, team, before, jobs }));
  }

  archive(id: string) {
    return this.locked(id, async () => {
      const name = id + '.json';
      if ((await this.load(this.live, name))?.end) await replaceFile(join(this.live, name), join(this.closed, name));
    });
  }
}
