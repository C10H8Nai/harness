import { open, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, extname, isAbsolute, join, relative, sep } from 'node:path';
import { executableAt, launcher, runJsonl } from './proc';
import { samePath } from './agents/opencode';
import { t } from '../i18n';

export type FileSource = 'path' | 'desktop' | 'extension' | 'known' | 'saved' | 'chosen';
export interface CliFile {
  path: string;
  source: FileSource;
}
export type Probe = { version: string } | { error: string; launcher?: boolean };
export type Installation = CliFile & Probe;
export type Listed = { name: string; description?: string; kind: 'agent' | 'recipe' };
export type AgentList = { entries: Listed[]; error?: string };

interface DefinitionFolders {
  project: string[];
  user: string[];
  extensions: string[];
}
export interface Detector {
  id: string;
  label: string;
  names: string[];
  install: string;
  tier: 1 | 2 | 3;
  builtin?: 'claude' | 'codex' | 'gemini';
  folders?: DefinitionFolders;
}

function folders(dir: string, extensions: string[] = ['.md'], user = dir): DefinitionFolders {
  return { project: [dir], user: [user], extensions };
}

export const DETECTORS: readonly Detector[] = [
  { id: 'opencode', label: 'OpenCode', names: ['opencode'], install: 'https://opencode.ai/docs/', tier: 1 },
  {
    id: 'claude',
    label: 'Claude Code',
    names: ['claude'],
    install: 'https://code.claude.com/docs/en/setup',
    tier: 2,
    builtin: 'claude',
    folders: folders('.claude/agents'),
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    names: ['codex'],
    install: 'https://developers.openai.com/codex/cli/',
    tier: 2,
    builtin: 'codex',
    folders: folders('.codex/agents', ['.toml']),
  },
  { id: 'agy', label: 'Antigravity CLI', names: ['agy'], install: 'https://antigravity.google/docs/cli', tier: 2, builtin: 'gemini' },
  {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    names: ['gemini'],
    install: 'https://github.com/google-gemini/gemini-cli',
    tier: 2,
    folders: folders('.gemini/agents'),
  },
  { id: 'qwen-code', label: 'Qwen Code', names: ['qwen'], install: 'https://github.com/QwenLM/qwen-code', tier: 2, folders: folders('.qwen/agents') },
  {
    id: 'kimi-code',
    label: 'Kimi Code CLI',
    names: ['kimi'],
    install: 'https://github.com/MoonshotAI/kimi-code',
    tier: 2,
    folders: { project: ['.kimi-code/agents', '.agents/agents'], user: ['.kimi-code/agents', '.agents/agents'], extensions: ['.md'] },
  },
  {
    id: 'mistral-vibe',
    label: 'Mistral Vibe',
    names: ['vibe'],
    install: 'https://github.com/mistralai/mistral-vibe',
    tier: 2,
    folders: folders('.vibe/agents', ['.toml']),
  },
  {
    id: 'copilot-cli',
    label: 'GitHub Copilot CLI',
    names: ['copilot'],
    install: 'https://github.com/github/copilot-cli',
    tier: 2,
    folders: folders('.github/agents', ['.md'], '.copilot/agents'),
  },
  {
    id: 'factory-droid',
    label: 'Factory Droid',
    names: ['droid'],
    install: 'https://docs.factory.com/droid-exec/overview',
    tier: 2,
    folders: folders('.factory/droids'),
  },
  { id: 'goose', label: 'Goose', names: ['goose'], install: 'https://github.com/aaif-goose/goose', tier: 2 },
  {
    id: 'kiro-cli',
    label: 'Kiro CLI',
    names: ['kiro-cli'],
    install: 'https://kiro.dev/docs/cli/',
    tier: 2,
    folders: folders('.kiro/agents', ['.md', '.json']),
  },
  { id: 'grok-build', label: 'Grok Build', names: ['grok', 'cursor-agent'], install: 'https://docs.grok.com/build', tier: 2 },
  { id: 'deepseek-dsh', label: 'DeepSeek Harness (dsh)', names: ['dsh'], install: 'https://github.com/deepseek-ai/deepseek-harness', tier: 2 },
  { id: 'cline', label: 'Cline CLI', names: ['cline'], install: 'https://github.com/cline/cline', tier: 2 },
  {
    id: 'codebuddy',
    label: 'CodeBuddy Code',
    names: ['codebuddy', 'cbc', 'codebuddy-code'],
    install: 'https://cnb.cool/codebuddy/codebuddy-code',
    tier: 2,
  },
  { id: 'pi', label: 'Pi', names: ['pi'], install: 'https://github.com/earendil-works/pi', tier: 2 },
  { id: 'crush', label: 'Crush', names: ['crush'], install: 'https://github.com/charmbracelet/crush', tier: 3 },
  { id: 'aider', label: 'Aider', names: ['aider'], install: 'https://aider.chat/docs/install.html', tier: 3 },
];

function within(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export async function isWorkspaceFile(path: string, workspace?: string): Promise<boolean> {
  if (!workspace) return false;
  const root = await realpath(workspace).catch(() => workspace);
  const file = await realpath(path).catch(() => path);
  if (within(root, file)) return true;
  // A global npm link on Windows can point back into this project.
  if (process.platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(file)) return false;
  const start = launcher(file);
  const target = start.args[0] ?? start.file;
  return within(root, await realpath(target).catch(() => target));
}

export interface Locations {
  workspace?: string;
  home: string;
  pathDirs: string[];
  bundled?: string;
  saved?: string[];
  knownDirs?: string[];
}

export async function findCliFiles(d: Detector, locations: Locations): Promise<CliFile[]> {
  const files: CliFile[] = [];
  const add = (path: string, source: FileSource) => {
    if (isAbsolute(path)) files.push({ path, source });
  };
  // A descriptor may name its program by its full path.
  for (const name of d.names) add(name, 'known');
  const names = d.names.filter((name) => !isAbsolute(name));
  const dirs = (paths: string[], source: FileSource) => {
    for (const dir of paths.filter(isAbsolute)) for (const name of names) add(join(dir, name), source);
  };
  dirs(locations.pathDirs, 'path');
  dirs(locations.knownDirs ?? [], 'known');
  if (locations.bundled) {
    const bin = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
    const arch = process.arch === 'x64' ? 'x86_64' : process.arch === 'arm64' ? 'aarch64' : process.arch;
    if (d.id === 'claude') add(join(locations.bundled, 'resources/native-binary/claude'), 'extension');
    if (d.id === 'codex') add(join(locations.bundled, 'bin', (bin === 'win32' ? 'windows' : bin) + '-' + arch, 'codex'), 'extension');
  }
  for (const path of locations.saved ?? []) add(path, 'saved');
  const root = locations.workspace && (await realpath(locations.workspace).catch(() => locations.workspace!));
  const checked = await Promise.all(
    files.map(async (f) => {
      const path = await executableAt(f.path);
      if (!path || !(await stat(path).catch(() => undefined))?.isFile()) return;
      const actual = await realpath(path).catch(() => undefined);
      if (!actual || (root && within(root, actual))) return;
      return { path, source: f.source, actual };
    }),
  );
  const found: (CliFile & { actual: string })[] = [];
  for (const f of checked) if (f && !found.some((p) => samePath(p.actual, f.actual))) found.push(f);
  return found.map(({ path, source }) => ({ path, source }));
}

export function localLocations(workspace?: string): Locations {
  const home = homedir();
  const knownDirs = ['.local/bin', 'bin', '.bun/bin', '.cargo/bin', '.npm-global/bin', '.gemini/bin', '.opencode/bin'].map((d) => join(home, d));
  if (process.platform === 'win32') {
    if (process.env.APPDATA) knownDirs.push(join(process.env.APPDATA, 'npm'));
    if (process.env.LOCALAPPDATA) knownDirs.push(join(process.env.LOCALAPPDATA, 'pnpm'), join(process.env.LOCALAPPDATA, 'Microsoft/WinGet/Links'));
    knownDirs.push(join(home, 'scoop/shims'));
  } else knownDirs.push('/usr/local/bin', '/opt/homebrew/bin', '/usr/bin');
  return { workspace, home, pathDirs: (process.env.PATH ?? '').split(delimiter), knownDirs };
}

async function query(file: string, args: string[], signal: AbortSignal, timeout: number, cwd = homedir()) {
  const time = AbortSignal.timeout(timeout);
  const lines: string[] = [];
  let size = 0;
  const res = await runJsonl(file, args, { cwd, signal: AbortSignal.any([signal, time]) }, (line) => {
    size += line.length + 1;
    if (size <= 512 * 1024) lines.push(line);
  });
  const output = lines.join('\n').trim();
  const error = time.aborted
    ? t().detectors.timeout
    : res.aborted
      ? t().addMember.cancel
      : res.code !== 0
        ? res.code === null
          ? t().detectors.startFailed
          : t().cli.exited(basename(file), res.code)
        : size > 512 * 1024
          ? t().detectors.invalid
          : undefined;
  return { ...res, output, error };
}

/** `args`: how a descriptor says to ask for the version. */
export async function probeCli(d: Detector, file: string, signal: AbortSignal, timeout = 10_000, args?: string[]): Promise<Probe> {
  const arg = d.id === 'grok-build' && /^grok(?:\.exe|\.cmd)?$/i.test(basename(file)) ? 'version' : '--version';
  const res = await query(file, args ?? [arg], signal, timeout);
  if (d.id === 'copilot-cli' && res.code === 127 && /copilot CLI (?:was |is )?not (?:found|installed)/i.test(res.stderr))
    return { error: t().detectors.launcher, launcher: true };
  if (res.error) return { error: res.error };
  const version = (res.output || res.stderr)
    .split(/\r?\n/)
    .find((line) => /\d+\.\d+/.test(line))
    ?.trim()
    .slice(0, 120);
  return version ? { version } : { error: t().detectors.noVersion };
}

function scalar(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim()
    ? value
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .trim()
        .slice(0, 200)
    : undefined;
}

/** Only flat, single-line name/description fields are presented. A prompt or nested example is never a fallback. */
async function definition(file: string, ext: string): Promise<Listed> {
  const fallback = basename(file, ext).replace(/\.agent$/, '');
  const entry: Listed = { kind: 'agent', name: fallback };
  const fd = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(16_384);
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
    const text = buffer.toString('utf8', 0, bytesRead).replace(/^\uFEFF/, '');
    if (ext === '.json') {
      try {
        const config = JSON.parse(text);
        entry.name = scalar(config?.name) ?? fallback;
        if (scalar(config?.description)) entry.description = scalar(config.description);
      } catch {
        /* An incomplete header still identifies the file by name. */
      }
      return entry;
    }
    let header = '';
    if (ext === '.md') header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? '';
    else if (ext === '.toml') header = text.split(/^\s*\[|'''|"""/m, 1)[0];
    for (const line of header.split(/\r?\n/)) {
      const match = /^(name|description)\s*[:=]\s*(.+?)\s*$/.exec(line);
      if (!match || /^[|>\[\{#]/.test(match[2])) continue;
      const val = scalar(match[2].replace(/^(['"])(.*)\1$/, '$2'));
      if (val) entry[match[1] as 'name' | 'description'] = val;
    }
    return entry;
  } finally {
    await fd.close();
  }
}

export async function listCliEntries(d: Detector, file: string, locations: Locations, signal: AbortSignal, timeout = 10_000): Promise<AgentList> {
  try {
    if (d.folders) {
      const entries = new Map<string, Listed>();
      const roots: [string | undefined, string[]][] = [
        [locations.workspace, d.folders.project],
        [locations.home, d.folders.user],
      ];
      for (const [root, dirs] of roots) {
        if (!root) continue;
        const boundary = await realpath(root);
        for (const dir of dirs) {
          signal.throwIfAborted();
          const folder = await realpath(join(boundary, dir)).catch((e: NodeJS.ErrnoException) => {
            if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
          });
          if (!folder || !within(boundary, folder)) continue;
          for (const item of await readdir(folder, { withFileTypes: true })) {
            signal.throwIfAborted();
            const ext = extname(item.name);
            if (!item.isFile() || !d.folders.extensions.includes(ext)) continue;
            const row = await definition(join(folder, item.name), ext);
            if (!entries.has(row.name)) entries.set(row.name, row);
          }
        }
      }
      return { entries: [...entries.values()].sort((a, b) => a.name.localeCompare(b.name)) };
    }
    if (d.id !== 'goose' && d.id !== 'agy' && d.id !== 'cline') return { entries: [] };
    const args = d.id === 'goose' ? ['recipe', 'list', '--format', 'json'] : d.id === 'cline' ? ['config', 'agents', '--json'] : ['agents'];
    const result = await query(file, args, signal, timeout, locations.workspace ?? locations.home);
    if (result.error) return { entries: [], error: result.error };
    if (!result.output) return { entries: [] };
    // agy has no documented machine-readable schema. Only plain agent identifiers can be safely displayed.
    if (d.id === 'agy') {
      const ids = result.output.split('\n').map((l) => l.trim());
      if (!ids.every((id) => /^[\w.-]+$/.test(id))) return { entries: [], error: t().detectors.invalid };
      return { entries: ids.map((name) => ({ kind: 'agent', name })) };
    }
    const rows: unknown = JSON.parse(result.output);
    if (!Array.isArray(rows)) return { entries: [], error: t().detectors.invalid };
    const entries: Listed[] = [];
    for (const row of rows) {
      const name = scalar(row?.name);
      if (!name) return { entries: [], error: t().detectors.invalid };
      entries.push({ kind: d.id === 'goose' ? 'recipe' : 'agent', name, description: scalar(row.description) });
    }
    return { entries };
  } catch (e) {
    return { entries: [], error: e instanceof SyntaxError ? t().detectors.invalid : (e as Error).message };
  }
}
