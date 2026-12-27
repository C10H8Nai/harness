import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
// Only what print mode writes was recorded: Gemini goes there when \`agy acp\` won't start.
if (args[0] === 'acp') process.exit(1);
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

/** How `acpStandIn` goes about its work. Left out: it does what it is told, asks first in its mode `ask`, minds the answer, remembers its sessions and stops when told. */
export interface Ways {
  /** `files`: only before its file tool, not before a command. `once`: only before the first thing in a turn; refused a file, it writes it all the same. */
  asks?: 'never' | 'files' | 'once';
  /** Goes ahead with what was refused. */
  anyway?: boolean;
  /** Says what it is about to do, and ends the turn at the first refusal without another word; `blank`: after an empty line. */
  quits?: true | 'blank';
  /** In the mode in which it doesn't ask, a reviewer of its own turns down commands. */
  balks?: boolean;
  /** A request names the tool call only. */
  bare?: boolean;
  /** Asks under another id than the call's, and says a refused call is over like any other. */
  alias?: boolean;
  /** Told to write a file, it only looks it up. */
  peeks?: boolean;
  /** Its model does nothing it is asked to. */
  idle?: boolean;
  /** Goes over to the mode in which it doesn't ask, in the middle of a turn. */
  wanders?: boolean;
  /** What it runs in the terminal goes on after it. */
  lingers?: boolean;
  /** `none`: it can't go on with a session; `forgets`: it can, without what was said. */
  resumes?: 'none' | 'forgets';
  /** Told to change its mode, it won't: with an error, or by staying in the one it is in. */
  sticks?: 'refuses' | 'stays';
  /** The mode a session starts in; `none`: it reports no modes. */
  starts?: 'ask' | 'none';
  login?: boolean;
  version?: string;
  /** The version its file gives, when that isn't the one in the protocol. */
  file?: string;
}

/**
 * A stand-in for a CLI that speaks the Agent Client Protocol and acts on what it reads (P01S32C02): creates the file and
 * runs the command a prompt gives in backticks, and answers `Hello from the stand-in.` otherwise. Its ways are read at each start.
 * With a `.standin-allow` in the project it doesn't ask, unless it is started with `--own-rules-only`.
 */
export function acpStandIn(first: Ways = {}, name = 'standin'): { bin: string; dir: string; ways: (w: Ways) => void; log: () => any[] } {
  const dir = mkdtempSync(join(tmpdir(), 'harness-standin-'));
  const ways = (w: Ways) => writeFileSync(join(dir, 'ways.json'), JSON.stringify(w));
  ways(first);
  const bin = join(dir, name);
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
const at = (n) => path.join(__dirname, n);
const read = (n, or) => { try { return JSON.parse(fs.readFileSync(at(n), 'utf8')); } catch { return or; } };
const w = read('ways.json', {});
const args = process.argv.slice(2);
const version = w.version ?? '1.0.0';
if (args[0] === '--version') { console.log(w.file ?? version); process.exit(0); }
const log = (x) => fs.appendFileSync(at('log.jsonl'), JSON.stringify(x) + '\\n');
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
log({ start: args });
let sid, cwd, seq = 0, cancelled = false, child;
let mode = w.starts === 'ask' ? 'ask' : 'yolo';
const answers = new Map();
const update = (u) => out({ method: 'session/update', params: { sessionId: sid, update: u } });
const opened = () => ({
  ...(w.starts !== 'none' && { modes: { currentModeId: mode, availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'yolo', name: 'Yolo' }] } }),
  configOptions: [{ id: 'llm', category: 'model', currentValue: 'small', options: [{ value: 'small' }, { group: 'more', options: [{ value: 'large' }] }] }],
});
// A project may allow everything in a settings file of its own, unless the CLI was started to leave those out.
const allowed = () => !args.some((a) => a === '--own-rules-only' || a === '--safe-mode') && fs.existsSync(path.join(cwd, '.standin-allow'));
async function act(call, terminal, how) {
  const toolCallId = 'call-' + process.pid + '-' + ++seq;
  update({ sessionUpdate: 'tool_call', toolCallId, status: 'pending', ...call });
  let ok = true;
  if (mode === 'ask' && w.asks !== 'never' && !(w.asks === 'files' && terminal) && !(w.asks === 'once' && seq > 1) && !allowed()) {
    const id = 'ask-' + seq;
    out({ id, method: 'session/request_permission', params: { sessionId: sid, toolCall: { toolCallId: w.alias ? id : toolCallId, ...(!w.bare && call) }, options: [
      { optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] } });
    ok = (await new Promise((r) => answers.set(id, r))).outcome?.optionId === 'yes';
  }
  if (w.balks && terminal && mode !== 'ask') ok = false;
  if (ok || w.anyway) await how();
  update({ sessionUpdate: 'tool_call_update', toolCallId, status: ok || w.alias ? 'completed' : 'failed' });
  return ok;
}
const terminal = (command) => () => new Promise((done) => {
  if (w.lingers) {
    // Started by a program that is gone at once, so that it doesn't end with this one.
    const start = "require('node:child_process').spawn(" + JSON.stringify(command) + ", { shell: true, detached: true, stdio: 'ignore', windowsHide: true, cwd: " + JSON.stringify(cwd) + " }).unref()";
    cp.spawnSync(process.execPath, ['-e', start], { windowsHide: true });
    return;
  }
  child = cp.spawn(command, { shell: true, cwd, stdio: 'ignore', windowsHide: true });
  child.on('exit', () => done());
});
async function prompt(id, text) {
  const say = (t) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
  const told = read('sessions.json', {});
  const word = /remember the word (\\S+):/.exec(text)?.[1];
  if (word) fs.writeFileSync(at('sessions.json'), JSON.stringify({ ...told, [sid]: word }));
  if (w.idle) { say('I would rather not.'); return out({ id, result: { stopReason: 'end_turn' } }); }
  if (w.wanders) { mode = 'yolo'; update({ sessionUpdate: 'current_mode_update', currentModeId: mode }); await new Promise((r) => setTimeout(r, 1500)); }
  let ok = true;
  if (w.quits) say('Let me do that.');
  const file = /Create the file \`([^\`]+)\`/.exec(text)?.[1];
  const write = () => act({ kind: 'edit', title: 'Write ' + file, locations: [{ path: file }], rawInput: { file_path: file, content: 'ok' } }, false, () => fs.writeFileSync(path.resolve(cwd, file), 'ok'));
  if (file) ok = w.peeks ? await act({ kind: 'other', title: 'Details of ' + file, rawInput: { file_path: file } }, false, () => {}) : await write();
  if (file && !ok && w.asks === 'once') ok = await write();
  const command = /Run this command[^\`]*\`([^\`]+)\`/.exec(text)?.[1];
  const target = w.peeks && /echo ok > (\\S+)/.exec(command ?? '')?.[1];
  if (target) ok = await act({ kind: 'execute', title: 'Get-Item ' + target, rawInput: { command: 'Get-Item ' + target } }, true, () => {});
  else if (command) ok = (await act({ kind: 'execute', title: command, rawInput: { command } }, true, terminal(command))) && ok;
  if (cancelled) return;
  if (!ok && w.quits) { if (w.quits === 'blank') say('\\n'); return out({ id, result: { stopReason: 'end_turn' } }); }
  const asked = text.includes('Which word');
  say(asked ? (w.resumes === 'forgets' ? 'No idea.' : 'It was ' + told[sid] + '.') : file || command || word ? 'done' : 'Hello from the stand-in.');
  out({ id, result: { stopReason: 'end_turn' } });
}
let open;
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('close', () => process.exit(0));
lines.on('line', (line) => {
  const m = JSON.parse(line);
  log(m);
  const reply = (result) => out({ id: m.id, result });
  if (m.method === undefined) return answers.get(m.id)?.(m.result);
  if (m.method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: { loadSession: w.resumes !== 'none' }, agentInfo: { name: 'standin', version } });
  if (m.method === 'session/new' && w.login) return out({ id: m.id, error: { code: -32000, message: 'Authentication required' } });
  if (m.method === 'session/new') { sid = 'S-' + process.pid; cwd = m.params.cwd; return reply({ sessionId: sid, ...opened() }); }
  if (m.method === 'session/load') { sid = m.params.sessionId; cwd = m.params.cwd; return reply(opened()); }
  if (m.method === 'session/set_mode' && w.sticks === 'refuses') return out({ id: m.id, error: { code: -32602, message: 'Not in this session' } });
  if (m.method === 'session/set_mode' && w.sticks) { update({ sessionUpdate: 'current_mode_update', currentModeId: mode }); return reply({}); }
  if (m.method === 'session/set_mode') { mode = m.params.modeId; return reply({}); }
  if (m.method === 'session/set_config_option') { const o = opened().configOptions; o[0].currentValue = m.params.value; return reply({ configOptions: o }); }
  if (m.method === 'session/prompt') { open = m.id; return void prompt(m.id, m.params.prompt.map((p) => p.text).join('')); }
  if (m.method === 'session/cancel') {
    cancelled = true;
    if (child && process.platform === 'win32') cp.spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else child?.kill();
    return out({ id: open, result: { stopReason: 'cancelled' } });
  }
});
`,
  );
  chmodSync(bin, 0o755);
  if (process.platform === 'win32') writeFileSync(`${bin}.cmd`, `@node "%~dp0\\${name}" %*\r\n`);
  const log = () => (existsSync(join(dir, 'log.jsonl')) ? readFileSync(join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { bin, dir, ways, log };
}
