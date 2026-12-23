import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { CliKnowledge } from '../core/agents/acpAgent';
import { BUNDLED_DESCRIPTORS, checkKey, fileKey, loadDescriptors, type CliCheck, type CliDescriptor, type DescriptorProblem, type LoadedDescriptor } from '../core/cliDescriptors';
import type { Logger } from '../core/proc';
import type { Autonomy } from '../core/types';

/**
 * The CLI descriptors of this computer and what their checks found (P01S32C02), in a file every window shares: a CLI
 * checked in one window works in the next. Both are read again whenever the CLIs are looked for.
 */
export class CliChecks implements CliKnowledge {
  list: LoadedDescriptor[] = BUNDLED_DESCRIPTORS.map((descriptor) => ({ descriptor, source: 'bundled' }));
  problems: DescriptorProblem[] = [];
  private checks: Record<string, CliCheck> = {};
  private writes: Promise<void> = Promise.resolve();

  constructor(
    /** The user's own descriptors. */
    readonly dir: string,
    private readonly file: string,
    private readonly log: Logger,
    /** A result changed while a member worked. */
    private readonly changed: () => void,
  ) {}

  async load(): Promise<void> {
    await this.writes;
    const [{ list, problems }, checks] = await Promise.all([loadDescriptors(this.dir), this.read()]);
    for (const p of problems) if (!this.problems.some((q) => q.file === p.file && q.reason === p.reason)) this.log.error(`CLI descriptor ${p.file}: ${p.reason}`);
    Object.assign(this, { list, problems, checks });
  }

  loaded(id: string): LoadedDescriptor | undefined {
    return this.list.find((x) => x.descriptor.id === id);
  }

  descriptor(id: string): CliDescriptor | undefined {
    return this.loaded(id)?.descriptor;
  }

  check(id: string, path: string): CliCheck | undefined {
    return this.checks[entry(id, path)];
  }

  /** The last check, when it is still about this very CLI. */
  valid(d: CliDescriptor, path: string, version: string): CliCheck | undefined {
    const check = this.check(d.id, path);
    return check?.key === checkKey(d, path, version) ? check : undefined;
  }

  save(id: string, path: string, check: CliCheck): Promise<void> {
    const key = entry(id, path);
    this.checks[key] = check;
    // Onto what the file holds now: another window may have checked another CLI since.
    this.writes = this.writes.then(async () => {
      const raw = JSON.stringify({ ...(await this.read()), [key]: check }, null, 2);
      const tmp = `${this.file}.${process.pid}.tmp`;
      await mkdir(dirname(this.file), { recursive: true });
      await writeFile(tmp, raw);
      await rename(tmp, this.file).catch(async (e) => {
        await rm(tmp, { force: true });
        throw e;
      });
    }).catch((e) => this.log.error(`couldn't save the check of ${id}: ${String(e)}`));
    return this.writes;
  }

  distrust(id: string, path: string, access: Autonomy, why: string): void {
    const check = this.check(id, path);
    if (!check) return;
    void this.save(id, path, { ...check, access: { ...check.access, [access]: { verdict: 'failed', why } } });
    this.changed();
  }

  private async read(): Promise<Record<string, CliCheck>> {
    try {
      const all: unknown = JSON.parse(await readFile(this.file, 'utf8'));
      return Object.fromEntries(Object.entries(all as Record<string, CliCheck>).filter(([, c]) => typeof c?.key === 'string' && !!c.access && !!c.resume && !!c.stop && Array.isArray(c.models)));
    } catch {
      return {};
    }
  }
}

const entry = (id: string, path: string) => `${id}|${fileKey(path)}`;
