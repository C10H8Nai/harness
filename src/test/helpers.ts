import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * The project folder the recorded runs worked in. Fixtures name it as "/data/harness"; the stand-ins below replay
 * them with this real folder instead, so a run can start in it on any machine.
 */
export const WS = mkdtempSync(join(tmpdir(), 'harness-ws-'));
const RECORDED_WS = '/data/harness';

/**
 * Codex runs turns on `codex app-server` (P01S04C07). Started that way, a stand-in speaks just enough of it to replay
 * a recorded `codex exec --json` run as one turn: each thread/start or thread/resume takes the next fixture (so only
 * runs count, not quota reads), turn/start plays it, and a recording that stops before its turn ends stops the server
 * the way the recorded CLI exited. Anything else it is asked gets an error, as quota queries got no answer before.
 */
const APP_SERVER = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const next = () => {
  const countFile = path.join(o.dir, 'count');
  const n = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0;
  fs.writeFileSync(countFile, String(n + 1));
  return o.fixtures[Math.min(n, o.fixtures.length - 1)];
};
// A recording names the folder it ran in; a stand-in given a real one (o.ws) replays it there.
const read = (f) => { const s = fs.readFileSync(f, 'utf8'); return o.recorded ? s.split(o.recorded).join(JSON.stringify(o.ws).slice(1, -1)) : s; };
const events = (f) => read(f).split('\n').map((l) => { try { return JSON.parse(l); } catch { return undefined; } }).filter(Boolean);
const extra = (f, ext) => { const p = f.replace(/\.jsonl$/, ext); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : undefined; };
const STATUS = { completed: 'completed', failed: 'failed', declined: 'declined' };
const item = (i) => {
  const status = STATUS[i.status] ?? 'inProgress';
  if (i.type === 'command_execution') return { type: 'commandExecution', id: i.id, command: i.command, exitCode: i.exit_code ?? null, status };
  if (i.type === 'file_change') return { type: 'fileChange', id: i.id, changes: (i.changes || []).map((c) => ({ path: c.path, kind: c.kind })), status };
  if (i.type === 'mcp_tool_call') return { type: 'mcpToolCall', id: i.id, server: i.server, tool: i.tool, status };
  if (i.type === 'web_search') return { type: 'webSearch', id: i.id, query: i.query };
};
const files = new Map();
let turns = 0;
function play(threadId, turnId, f) {
  const said = new Map();
  for (const e of events(f)) {
    const send = (method, params) => out({ method, params: { threadId, turnId, ...params } });
    const i = e.item || {};
    if (/^item\./.test(e.type) && i.type === 'agent_message') {
      const text = String(i.text || '');
      const prev = said.get(i.id) || '';
      if (text.startsWith(prev) && text.length > prev.length) send('item/agentMessage/delta', { itemId: i.id, delta: text.slice(prev.length) });
      said.set(i.id, text);
      if (e.type === 'item.completed') send('item/completed', { item: { type: 'agentMessage', id: i.id, text } });
    } else if (/^item\./.test(e.type) && item(i)) send(e.type === 'item.completed' ? 'item/completed' : 'item/started', { item: item(i) });
    else if (e.type === 'error') send('error', { error: { message: e.message }, willRetry: /^Reconnecting/i.test(e.message || '') });
    else if (e.type === 'turn.completed' || e.type === 'turn.failed') {
      if (e.usage) {
        const u = { inputTokens: e.usage.input_tokens || 0, cachedInputTokens: e.usage.cached_input_tokens || 0, outputTokens: e.usage.output_tokens || 0 };
        send('thread/tokenUsage/updated', { tokenUsage: { total: u, last: u } });
      }
      const failed = e.type === 'turn.failed';
      return send('turn/completed', { turn: { id: turnId, status: failed ? 'failed' : 'completed', error: failed ? { message: e.error?.message } : null } });
    }
  }
  const code = Number((extra(f, '.exit') || '1').trim());
  process.stderr.write(extra(f, '.stderr') || '', () => process.exit(code));
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  const p = m.params || {};
  if (m.method === 'initialize') return out({ id: m.id, result: { userAgent: 'fake' } });
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    const f = next();
    const id = p.threadId || (events(f).find((e) => e.type === 'thread.started') || {}).thread_id || 'thread-fake';
    files.set(id, f);
    return out({ id: m.id, result: { thread: { id } } });
  }
  if (m.method === 'turn/start') {
    const turnId = 'turn-' + ++turns;
    out({ id: m.id, result: { turn: { id: turnId, status: 'inProgress' } } });
    out({ method: 'turn/started', params: { threadId: p.threadId, turn: { id: turnId, status: 'inProgress' } } });
    return setImmediate(() => play(p.threadId, turnId, files.get(p.threadId)));
  }
  out({ id: m.id, error: { code: -32601, message: 'not in the recording' } });
}).on('close', () => process.exit(0));
`;

/**
 * The stand-in CLIs are small node scripts, so the tests run on Windows too: `cli` is the script (with a shebang for
 * Linux and macOS) and, on Windows, `cli.cmd` is the kind of shim npm writes, which Harness starts with node.
 */
function writeCli(dir: string, options: { fixtures: string[]; quota: boolean; stdin: boolean }): string {
  const bin = join(dir, 'cli');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const o = ${JSON.stringify({ ...options, fixtures: options.fixtures.map((f) => resolve(__dirname, '../src/test/fixtures', f)), dir, ws: WS, recorded: RECORDED_WS })};
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.0.0-fake'); process.exit(0); }
// Codex's app server: the stand-in below replays the fixtures as its turns.
if (o.quota && args[0] === 'app-server') {
${APP_SERVER}
  return;
}
// Quota queries (\`-p /usage\`) and Claude's model list (\`-p --input-format …\`) get no answer and don't count as runs.
if (o.quota && args[0] === '-p' && (args[1] === '/usage' || args[1] === '--input-format')) process.exit(0);
// Each run replays the next fixture; the last one repeats.
const countFile = path.join(o.dir, 'count');
const n = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0;
fs.writeFileSync(countFile, String(n + 1));
const f = o.fixtures[Math.min(n, o.fixtures.length - 1)];
const replay = () => {
  // A fixture "x.jsonl" may come with "x.stderr" (printed to stderr) and "x.exit" (the exit code).
  const text = fs.readFileSync(f, 'utf8').split(o.recorded).join(JSON.stringify(o.ws).slice(1, -1));
  const base = f.replace(/\.jsonl$/, '');
  const stderr = fs.existsSync(base + '.stderr') ? fs.readFileSync(base + '.stderr', 'utf8') : '';
  const code = fs.existsSync(base + '.exit') ? Number(fs.readFileSync(base + '.exit', 'utf8').trim()) : 0;
  process.stdout.write(text, () => (stderr ? process.stderr.write(stderr, () => process.exit(code)) : process.exit(code)));
};
// A Claude run that takes messages mid-turn (\`--input-format stream-json\`, P01S04C03) keeps stdin open until its
// result: there the first line is the whole prompt.
if (o.stdin && args.includes('--input-format')) require('node:readline').createInterface({ input: process.stdin }).once('line', replay);
else if (o.stdin) {
  process.stdin.on('data', () => {});
  process.stdin.on('end', replay);
  process.stdin.on('error', replay);
} else replay();
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  if (process.platform === 'win32') writeFileSync(`${bin}.cmd`, '@node "%~dp0\cli" %*\r\n');
  return bin;
}

/** A stand-in CLI that ignores its arguments and replays a recorded stream from fixtures/. */
export function fakeCli(fixture: string): string {
  return writeCli(mkdtempSync(join(tmpdir(), 'harness-fake-')), { fixtures: [fixture], quota: true, stdin: true });
}

/** A stand-in CLI that answers anything, quota queries included, with a recorded reply (stdin unread). */
export function fakeReplyCli(fixture: string): string {
  return writeCli(mkdtempSync(join(tmpdir(), 'harness-fake-')), { fixtures: [fixture], quota: false, stdin: false });
}

/** Like fakeCli, but each run replays the next fixture (the last one repeats). `--version` doesn't count. */
export function fakeCliSeq(fixtures: string[]): string {
  return writeCli(mkdtempSync(join(tmpdir(), 'harness-fake-')), { fixtures, quota: true, stdin: true });
}
