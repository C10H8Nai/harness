import { trackChild } from './processTracking';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { access, constants } from 'node:fs/promises';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join } from 'node:path';
import { t } from '../i18n';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

export interface Logger {
  info(msg: string): void;
  error(msg: string): void;
}

export const nullLogger: Logger = { info: () => {}, error: () => {} };

/** How long the output may stay open once the CLI has ended. Its last lines come within moments. */
const LINGER_MS = 2000;

/**
 * Calls `done` once the process has ended and its output is read. A program the CLI started keeps the output open
 * for as long as it runs, after the CLI itself is gone: past a moment that output is let go of instead of waited for.
 */
export function whenGone(child: ChildProcess, done: (code: number | null) => void, lingerMs = LINGER_MS): void {
  let ended = false;
  const end = (code: number | null) => {
    if (ended) return;
    ended = true;
    done(code);
  };
  child.once('close', end);
  child.once('exit', (code) => {
    setTimeout(() => {
      if (ended) return;
      // Ended like at the end of the output, so a last line without a newline still reaches its reader.
      const outputs = [child.stdout, child.stderr].filter((s) => s && !s.destroyed) as Readable[];
      let open = outputs.length;
      for (const s of outputs) {
        // What the program writes after this is dropped.
        s.on('error', () => {});
        s.once('end', () => {
          s.destroy();
          if (--open === 0) end(code);
        });
        s.push(null);
      }
      // An output nobody reads never ends.
      setTimeout(() => {
        for (const s of outputs) s.destroy();
        end(code);
      }, 500).unref();
    }, lingerMs).unref();
  });
}

/** Ports `fetch` and the browser refuse to connect to (Fetch standard, "bad port"), among those the system hands out. */
const BAD_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

/** Listens on a free local port that the panel and a CLI's `fetch` will connect to, and returns it. */
export async function listenLocal(server: Server, bad = (port: number) => BAD_PORTS.has(port)): Promise<number> {
  for (;;) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const { port } = server.address() as AddressInfo;
    if (!bad(port)) return port;
    await new Promise((resolve) => server.close(resolve));
  }
}

/** A free local port fetch accepts, for a server another program opens itself. */
export async function freeLocalPort(): Promise<number> {
  const server = createServer();
  try {
    return await listenLocal(server);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

export interface JsonlRun {
  unsent?: true;
  code: number | null;
  stderr: string;
  aborted: boolean;
}

/** The stdin of a running CLI that reads its input as a stream (P01S04C03). */
export interface StdinPipe {
  /** False when stdin is closed already or the process is gone: nothing was written. */
  write(text: string): boolean;
  /** Closes stdin: a CLI reading a stream of messages finishes its turn and exits. */
  end(): void;
  /** Ends the process group without counting as aborted: the run's result so far stands. */
  kill(): void;
}

/**
 * Spawns a CLI, feeds `stdin`, and calls `onLine` for every stdout line.
 * Aborting kills the whole process group so tool subprocesses die too.
 */
export function runJsonl(
  cmd: string,
  args: string[],
  /**
   * `holdStdin`: write stdin but keep it open (servers that quit on EOF); end the run via `signal`.
   * `onStdin`: likewise kept open, and handed over to write more while the CLI runs and to close it.
   */
  opts: {
    cwd: string;
    stdin?: string;
    holdStdin?: boolean;
    onStdin?: (pipe: StdinPipe) => void;
    signal: AbortSignal;
    env?: NodeJS.ProcessEnv;
    log?: Logger;
  },
  onLine: (line: string) => void,
): Promise<JsonlRun> {
  const log = opts.log ?? nullLogger;
  log.info(`$ ${cmd} ${args.map(quoteForLog).join(' ')}  (cwd: ${opts.cwd})`);

  return new Promise((resolve) => {
    if (opts.signal.aborted) return resolve({ code: null, stderr: '', aborted: true });

    const start = launcher(cmd);
    const child = spawn(start.file, [...start.args, ...args], {
      windowsHide: true,
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    trackChild(child);
    let stderr = '';
    let aborted = false;
    let settled = false;

    const kill = (sig: NodeJS.Signals) => {
      if (child.exitCode !== null || child.pid === undefined) return;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, sig);
        // Windows has no process groups to signal: taskkill ends the tree, so a CLI started through node dies with it.
        else spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill(sig));
      } catch {
        /* already gone */
      }
    };
    const end = () => {
      kill('SIGTERM');
      setTimeout(() => kill('SIGKILL'), 3000).unref();
    };
    const onAbort = () => {
      aborted = true;
      end();
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });

    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        onLine(line);
      } catch (e) {
        log.error(`line handler failed: ${String(e)}`);
      }
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
      if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
    });

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      opts.signal.removeEventListener('abort', onAbort);
      rl.close();
      if (stderr.trim()) log.info(`[stderr] ${stderr.trim().slice(-2000)}`);
      resolve({ code, stderr, aborted, ...(!child.pid && { unsent: true as const }) });
    };
    child.on('error', (err: NodeJS.ErrnoException) => {
      // spawn reports a missing cwd as ENOENT of the binary, which sends people hunting the wrong problem.
      const missingCwd = err.code === 'ENOENT' && !existsSync(opts.cwd);
      stderr += `\n${missingCwd ? t().cli.missingCwd(opts.cwd) : err.message}`;
      finish(null);
    });
    whenGone(child, finish);

    child.stdin.on('error', () => {});
    if (opts.onStdin) {
      child.stdin.write(opts.stdin ?? '');
      const open = () => child.stdin.writable && !child.stdin.writableEnded && child.exitCode === null && !settled;
      opts.onStdin({
        write: (text) => open() && (child.stdin.write(text), true),
        end: () => {
          if (!child.stdin.writableEnded) child.stdin.end();
        },
        kill: end,
      });
    } else if (opts.holdStdin) child.stdin.write(opts.stdin ?? '');
    else child.stdin.end(opts.stdin ?? '');
  });
}

/** Runs a command and returns trimmed stdout (`--version` checks, quota queries). */
export async function runText(cmd: string, args: string[], timeoutMs = 10_000): Promise<string> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let out = '';
  try {
    const res = await runJsonl(cmd, args, { cwd: homedir(), signal: ac.signal }, (l) => (out += l + '\n'));
    if (res.code !== 0) throw new Error(res.stderr.trim() || `exit code ${res.code}`);
    return out.trim();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves a binary name to an absolute path. Editors launched from the desktop
 * often miss shell PATH entries like ~/.local/bin, so common dirs are checked too.
 */
export async function resolveBinary(nameOrPath: string): Promise<string | undefined> {
  return (await resolveBinaries(nameOrPath, true))[0];
}

/** Every file `nameOrPath` resolves to, in the order `resolveBinary` tries them; `first` stops at the first. */
export async function resolveBinaries(nameOrPath: string, first = false): Promise<string[]> {
  if (isAbsolute(nameOrPath)) {
    const found = await executableAt(nameOrPath);
    return found ? [found] : [];
  }
  const home = homedir();
  const dirs = [
    ...(process.env.PATH ?? '').split(delimiter),
    join(home, '.local', 'bin'),
    join(home, 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.cargo', 'bin'),
    // Where Antigravity installs agy; its installer does not always add the folder to PATH.
    join(home, '.gemini', 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/usr/bin',
  ];
  const nvmBin = process.env.NVM_BIN;
  if (nvmBin) dirs.push(nvmBin);
  const found: string[] = [];
  for (const dir of dirs) {
    if (!dir) continue;
    const match = await executableAt(join(dir, nameOrPath));
    if (!match) continue;
    found.push(match);
    if (first) break;
  }
  return found;
}

const WINDOWS = process.platform === 'win32';
/** What a bare name can stand for on Windows, in the order tried. `launcher()` starts the script shims among them. */
const WINDOWS_EXTS = ['.exe', '.com', '.cmd', '.bat'];

/**
 * The file to start for a path. On Windows "codex" means codex.exe or codex.cmd: the file of that exact name, when
 * there is one, is the shell script npm puts next to codex.cmd, and Windows can't start it.
 */
export async function executableAt(path: string, windows = WINDOWS): Promise<string | undefined> {
  const candidates = windows && !WINDOWS_EXTS.includes(extname(path).toLowerCase()) ? WINDOWS_EXTS.map((ext) => path + ext) : [path];
  for (const candidate of candidates) if (await isExecutable(candidate)) return candidate;
  return undefined;
}

/**
 * How to start `cmd` without a shell. Node refuses to spawn .cmd and .bat files directly, and a shell would get the
 * prompt on its command line, where `&`, `%` and quotes mean something. The shims npm, pnpm and yarn write only run a
 * script with node, so that is done here instead. Any other batch file is left as it is and fails to start.
 */
export function launcher(cmd: string, windows = WINDOWS): { file: string; args: string[] } {
  const asIs = { file: cmd, args: [] };
  if (!windows) return asIs;
  // Yarn's global shims point at another shim: follow a few of them to the script or the program.
  let file = cmd;
  for (let hops = 0; hops < 4 && /\.(cmd|bat)$/i.test(file); hops++) {
    const shim = readShim(file);
    if (!shim) return asIs;
    if (shim.node) {
      const bundled = join(dirname(file), 'node.exe');
      return { file: existsSync(bundled) ? bundled : 'node', args: [shim.target] };
    }
    file = shim.target;
  }
  return /\.(cmd|bat)$/i.test(file) ? asIs : { file, args: [] };
}

/** `"%_prog%"  "%dp0%\node_modules\pkg\cli.js" %*`, with node named in any of the ways the shim writers do. */
const NODE_SHIM = /(?:"%_prog%"|"%(?:~dp0|dp0%)[\\/]node\.exe"|(?<![\w.\\/"%-])node(?:\.exe)?)\s+"([^"\r\n]+)"\s+%\*/i;
/** `@"%~dp0\..\tool.cmd"   %*` as the whole file: a shim of a program or of another shim. */
const DIRECT_SHIM = /^@?"([^"\r\n]+)"\s+%\*$/;

/**
 * What a shim written by npm, pnpm or yarn runs, and whether it runs it with node. A batch file that does anything
 * else (sets variables first, runs several commands) is not one: skipping its other lines would change what it does.
 */
export function readShim(shim: string): { target: string; node: boolean } | undefined {
  let text: string;
  try {
    text = readFileSync(shim, 'utf8');
  } catch {
    return undefined;
  }
  const viaNode = NODE_SHIM.exec(text);
  const raw = viaNode?.[1] ?? DIRECT_SHIM.exec(text.trim())?.[1];
  if (!raw) return undefined;
  // The target is next to the shim ("%~dp0\…", "%dp0%\…") or, when pnpm's store is on another drive, absolute.
  const relative = /^%(?:~dp0|dp0%)[\\/]?(.+)$/.exec(raw)?.[1];
  const target = relative ? join(dirname(shim), ...relative.split(/[\\/]/)) : /^(?:[A-Za-z]:[\\/]|\\\\)/.test(raw) ? raw : undefined;
  return target ? { target, node: !!viaNode } : undefined;
}

async function isExecutable(p: string): Promise<boolean> {
  try {
    await access(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function quoteForLog(a: string): string {
  const short = a.length > 160 ? `${a.slice(0, 160)}…(${a.length} chars)` : a;
  return /[\s"'$`\\]/.test(short) ? JSON.stringify(short) : short;
}

export function tryParseJson(line: string): any {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * Opens a file in the program Windows has for its type, and says whether that worked. VS Code's `openExternal` hands
 * over an address instead of a path, in which Windows garbles every letter outside ASCII and then finds no such file.
 */
export function openOnWindows(file: string): Promise<boolean> {
  // With its full path: Windows would look in the current folder first.
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // The path travels outside the command, so nothing in a file name is read as PowerShell.
  const env = { ...process.env, HARNESS_OPEN: file };
  return new Promise((resolve) => {
    execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', '[void][Diagnostics.Process]::Start($env:HARNESS_OPEN)'],
      { env, windowsHide: true, timeout: 15_000 }, (error) => resolve(!error));
  });
}
