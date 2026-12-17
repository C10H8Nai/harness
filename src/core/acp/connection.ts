import { trackChild } from '../processTracking';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { t } from '../../i18n';
import { type Logger, launcher, nullLogger } from '../proc';

/** An error reply to one of our requests. */
export class AcpError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export interface AcpHandlers {
  /** Throw for a protocol error. An abandoned request (stop or disconnect) resolves to undefined. */
  request(method: string, params: any, id: string | number): Promise<unknown> | unknown;
  /** A notification the CLI sends us (`session/update`). */
  notification(method: string, params: any): void;
}

export interface AcpExit {
  code: number | null;
  stderr: string;
}

/**
 * JSON-RPC 2.0 over a child process's stdio, one message per line, as the Agent Client Protocol has it.
 * It starts and writes to the process itself, so a run can send more while the CLI works (P01S04C05 will).
 */
export class AcpConnection {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, { method: string; resolve: (v: any) => void; reject: (e: AcpError) => void }>();
  private seq = 0;
  private stderr = '';
  private done = false;
  /** Resolves once the process is gone; every request still waiting has failed by then. */
  readonly exited: Promise<AcpExit>;

  constructor(
    cmd: string,
    args: string[],
    opts: { cwd: string; env?: NodeJS.ProcessEnv; log?: Logger },
    private readonly handlers: AcpHandlers,
  ) {
    const log = opts.log ?? nullLogger;
    log.info(`$ ${cmd} ${args.join(' ')}  (cwd: ${opts.cwd})`);
    // npm's .cmd shims can't be spawned directly on Windows: start the script they run with node instead.
    const start = launcher(cmd);
    this.child = spawn(start.file, [...start.args, ...args], {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      // Its own process group, so a stop can end the tools the CLI started as well.
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    this.exited = new Promise((resolve) => {
      const finish = (code: number | null, extra = '') => {
        if (this.done) return;
        this.done = true;
        this.stderr += extra;
        for (const p of this.pending.values()) p.reject(new AcpError(p.method, -32000, this.exitText(cmd, code)));
        this.pending.clear();
        if (this.stderr.trim()) log.info(`[stderr] ${this.stderr.trim().slice(-2000)}`);
        resolve({ code, stderr: this.stderr });
      };
      this.child.on('error', (err: NodeJS.ErrnoException) => {
        // spawn reports a missing cwd as ENOENT of the binary, which sends people hunting the wrong problem.
        finish(null, `\n${err.code === 'ENOENT' && !existsSync(opts.cwd) ? t().cli.missingCwd(opts.cwd) : err.message}`);
      });
      this.child.on('close', (code) => finish(code));
    });
    trackChild(this.child);
    this.child.stderr!.on('data', (d: Buffer) => {
      this.stderr = (this.stderr + d.toString()).slice(-20_000);
    });
    this.child.stdin!.on('error', () => {});
    const lines = createInterface({ input: this.child.stdout! });
    lines.on('line', (line) => {
      if (!line.trim()) return;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        log.info(`acp: not JSON: ${line.slice(0, 200)}`);
        return;
      }
      this.dispatch(msg, log);
    });
  }

  get closed(): boolean {
    return this.done;
  }

  request<T = any>(method: string, params: unknown): Promise<T> {
    return new Promise((resolve, reject) => this.call(method, params, resolve, reject));
  }

  /** A request whose reply is handled in its place among the notifications; a promise would hear of it after them. */
  call(method: string, params: unknown, resolve: (result: any) => void, reject: (e: AcpError) => void): void {
    if (this.done) return reject(new AcpError(method, -32000, this.exitText('', this.child.exitCode)));
    const id = ++this.seq;
    this.pending.set(id, { method, resolve, reject });
    this.send({ jsonrpc: '2.0', id, method, params });
  }

  notify(method: string, params: unknown): void {
    if (!this.done) this.send({ jsonrpc: '2.0', method, params });
  }

  /** Closes stdin (the CLI exits on EOF) and waits; ends the process tree if it lingers. */
  async close(graceMs = 3000): Promise<AcpExit> {
    if (!this.done) this.child.stdin!.end();
    const timer = setTimeout(() => this.kill(), graceMs);
    try {
      return await this.exited;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Ends the CLI and the tools it started. */
  kill(): void {
    const pid = this.child.pid;
    if (this.done || pid === undefined) return;
    try {
      if (process.platform !== 'win32') {
        process.kill(-pid, 'SIGTERM');
        setTimeout(() => {
          try {
            if (!this.done) process.kill(-pid, 'SIGKILL');
          } catch {
            /* already gone */
          }
        }, 3000).unref();
        // Windows has no process groups to signal and child.kill ends the CLI alone: taskkill ends the tree.
      } else spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => this.child.kill());
    } catch {
      /* already gone */
    }
  }

  private send(packet: object): void {
    this.child.stdin!.write(`${JSON.stringify(packet)}\n`);
  }

  private dispatch(msg: any, log: Logger): void {
    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new AcpError(p.method, msg.error.code ?? -32000, String(msg.error.message ?? 'error'), msg.error.data));
      else p.resolve(msg.result);
      return;
    }
    if (!msg.method) return;
    if (msg.id === undefined || msg.id === null) {
      try {
        this.handlers.notification(msg.method, msg.params);
      } catch (e) {
        log.error(`acp: ${msg.method} handler failed: ${String(e)}`);
      }
      return;
    }
    Promise.resolve()
      .then(() => this.handlers.request(msg.method, msg.params, msg.id))
      .then(
        (result) => { if (result !== undefined) this.reply({ jsonrpc: '2.0', id: msg.id, result }); },
        (e) => this.reply({ jsonrpc: '2.0', id: msg.id, error: { code: e instanceof AcpError ? e.code : -32603, message: String(e?.message ?? e) } }),
      );
  }

  /** A reply to the CLI's own request, unless the process is gone meanwhile. */
  private reply(packet: object): void {
    if (!this.done && this.child.stdin!.writable) this.send(packet);
  }

  private exitText(cmd: string, code: number | null): string {
    const tail = this.stderr
      .trim()
      .split('\n')
      .filter((l) => l.trim())
      .slice(-2)
      .join('\n');
    return tail || t().cli.exited(cmd || 'acp', code);
  }
}
