import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { t } from '../i18n';
import type { Detector } from './cliDetectors';
import { executableAt } from './proc';
import type { Autonomy } from './types';

/**
 * How to start a CLI that speaks the Agent Client Protocol (P01S32C02 D5). The ones Harness ships and the ones the user
 * writes have the same fields and go through the same check.
 */
export interface CliDescriptor {
  schemaVersion: 1;
  /** A stable type id: the members that run this CLI name it. */
  id: string;
  label: string;
  /** The executable's name on PATH, or its full path. */
  command: string;
  /** Start its ACP server over stdio. */
  args: string[];
  /** The connector it needs: a field of its own so that others can be added without a new format. */
  adapter: 'acp';
  versionArgs: string[];
  /**
   * How to be sure the CLI asks before it acts, for read-only work and edits: the mode in which it does, and the
   * arguments that keep a project's own settings from allowing things. Without it the CLI only works with full access.
   */
  restricted?: { mode: string; args: string[] };
  /** Names of the environment variables it needs, never their values. */
  envNames: string[];
}

export interface LoadedDescriptor {
  descriptor: CliDescriptor;
  source: 'bundled' | 'user';
}

export interface DescriptorProblem {
  file: string;
  reason: string;
}

const own = (id: string, label: string, command: string, args: string[], more: Partial<CliDescriptor> = {}): CliDescriptor => ({
  schemaVersion: 1, id, label, command, args, adapter: 'acp', versionArgs: ['--version'], envNames: [], ...more,
});

/**
 * Taken from each CLI's documentation and the ACP registry on 2026-12-23. That is not a promise that they work: the user's
 * own check decides. `restricted` is only there when the documentation says how to leave a project's settings out.
 */
export const BUNDLED_DESCRIPTORS: readonly CliDescriptor[] = [
  // Safe mode leaves out permission rules, hooks and MCP servers from settings files. Its subagents edit without asking.
  own('qwen-code', 'Qwen Code', 'qwen', ['--acp'], { restricted: { mode: 'default', args: ['--safe-mode', '--exclude-tools', 'agent'] } }),
  own('gemini-cli', 'Gemini CLI', 'gemini', ['--acp']),
  own('copilot-cli', 'GitHub Copilot CLI', 'copilot', ['--acp']),
  own('kimi-code', 'Kimi Code CLI', 'kimi', ['acp']),
  own('cline', 'Cline CLI', 'cline', ['--acp']),
  own('codebuddy', 'CodeBuddy Code', 'codebuddy', ['--acp']),
  own('goose', 'Goose', 'goose', ['acp']),
  own('kiro-cli', 'Kiro CLI', 'kiro-cli', ['acp']),
  // Its earlier name, cursor-agent, takes other arguments: someone who still has that one writes a descriptor for it.
  own('grok-build', 'Grok Build', 'grok', ['agent', 'stdio'], { versionArgs: ['version'] }),
  own('mistral-vibe', 'Mistral Vibe', 'vibe-acp', []),
  // One process per turn is how Harness runs a CLI, so not the daemon the registry names.
  own('factory-droid', 'Factory Droid', 'droid', ['exec', '--output-format', 'acp']),
  own('deepseek-dsh', 'DeepSeek Harness (dsh)', 'dsh', ['acp']),
];

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Reads one descriptor; throws with what is wrong, for the user who wrote it. */
export function parseDescriptor(text: string): CliDescriptor {
  const s = t().descriptors;
  let d: any;
  try {
    d = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(s.notJson);
  }
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error(s.notJson);
  const bad = (field: string) => new Error(s.field(field));
  const str = (v: unknown, field: string): string => {
    if (typeof v !== 'string' || !v.trim() || /[\x00-\x1f]/.test(v)) throw bad(field);
    return v.trim();
  };
  const list = (v: unknown, field: string, fallback?: string[]): string[] => {
    if (v === undefined && fallback) return fallback;
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && !x.includes('\0'))) throw bad(field);
    return v;
  };
  if (d.schemaVersion !== 1) throw bad('schemaVersion');
  const id = str(d.id, 'id');
  // OpenCode and the built-in ones have connectors of their own: a descriptor by their name would never be used.
  if (!ID.test(id) || RESERVED.has(id)) throw bad('id');
  if (d.adapter !== undefined && d.adapter !== 'acp') throw bad('adapter');
  if (d.agentDiscovery !== undefined && d.agentDiscovery?.source !== 'default') throw bad('agentDiscovery.source');
  const envNames = list(d.envNames, 'envNames', []);
  // A value pasted where a name belongs would be a key in a file: refuse it rather than keep it.
  if (!envNames.every((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n))) throw bad('envNames');
  const r = d.restricted;
  if (r !== undefined && (!r || typeof r !== 'object')) throw bad('restricted');
  return {
    schemaVersion: 1, id, label: str(d.label, 'label').slice(0, 60), command: str(d.command, 'command'), args: list(d.args, 'args'), adapter: 'acp',
    versionArgs: list(d.versionArgs, 'versionArgs', ['--version']), envNames,
    ...(r && { restricted: { mode: str(r.mode, 'restricted.mode'), args: list(r.args, 'restricted.args', []) } }),
  };
}

const RESERVED = new Set(['opencode', 'claude', 'codex', 'agy']);

/**
 * The descriptors there are now: those Harness ships and the `*.json` files of `dir`, the user's own folder. The user's
 * goes before Harness's own with the same id, so a CLI that changed its arguments can be put right without a new
 * version. A file that can't be read as one is reported and the others are used.
 */
export async function loadDescriptors(dir: string): Promise<{ list: LoadedDescriptor[]; problems: DescriptorProblem[] }> {
  const problems: DescriptorProblem[] = [];
  const mine = new Map<string, CliDescriptor>();
  const files = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((f) => f.isFile() && extname(f.name).toLowerCase() === '.json');
  for (const { name } of files.sort((a, b) => a.name.localeCompare(b.name))) {
    try {
      const d = parseDescriptor(await readFile(join(dir, name), 'utf8'));
      if (mine.has(d.id)) throw new Error(t().descriptors.twice(d.id));
      mine.set(d.id, d);
    } catch (e) {
      problems.push({ file: name, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  const bundled = BUNDLED_DESCRIPTORS.map((d): LoadedDescriptor => {
    const user = mine.get(d.id);
    mine.delete(d.id);
    return user ? { descriptor: user, source: 'user' } : { descriptor: d, source: 'bundled' };
  });
  return { list: [...bundled, ...[...mine.values()].map((descriptor): LoadedDescriptor => ({ descriptor, source: 'user' }))], problems };
}

/** A descriptor's CLI as the catalogue looks for it, when it isn't one the catalogue knows. */
export function descriptorDetector(d: CliDescriptor): Detector {
  return { id: d.id, label: d.label, names: [d.command], install: '', tier: 2 };
}

/**
 * The file a descriptor starts, going by one `found` for its CLI: that one, or the one its command names in the same
 * folder (a CLI may keep its ACP server in a program of its own: `vibe` and `vibe-acp`).
 */
export async function descriptorFile(d: CliDescriptor, found: string): Promise<string | undefined> {
  if (isAbsolute(d.command)) return executableAt(d.command);
  const name = (p: string) => basename(p).replace(/\.(?:exe|cmd|bat|com)$/i, '').toLowerCase();
  return name(found) === name(d.command) ? found : executableAt(join(dirname(found), d.command));
}

/** A path as checks are kept by: the same file gives the same one. */
export function fileKey(path: string): string {
  const full = resolve(path);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

/** What a check was made of (D11): another descriptor, file or version is another CLI until it has been checked. */
export function checkKey(d: CliDescriptor, path: string, version: string): string {
  const { label: _, ...rest } = d;
  return createHash('sha256').update(JSON.stringify([rest, fileKey(path), version])).digest('hex').slice(0, 32);
}

/** One of the things the check looks at. `skipped`: this CLI has no way to do it, so nothing was tried. */
export type Verdict = 'passed' | 'failed' | 'unverified' | 'skipped';
export interface CheckStep {
  verdict: Verdict;
  /** Why it isn't passed. */
  why?: string;
}

/** What Harness found out about a CLI (D7), kept per descriptor and file. */
export interface CliCheck {
  key: string;
  at: number;
  version: string;
  /** The version it gave in the ACP handshake: compared on every run, which costs no extra start of the CLI. */
  acpVersion?: string;
  access: Record<Autonomy, CheckStep>;
  resume: CheckStep;
  stop: CheckStep;
  models: string[];
}

/** The most turns the check gives this CLI. In each it calls its model once or more, as it sees fit. */
export function checkCalls(d: CliDescriptor): number {
  return d.restricted ? 7 : 3;
}

/** It may join the team: it can be stopped, and there is at least one access it can be held to. */
export function mayJoin(check: CliCheck): boolean {
  return check.stop.verdict === 'passed' && Object.values(check.access).some((a) => a.verdict === 'passed');
}
