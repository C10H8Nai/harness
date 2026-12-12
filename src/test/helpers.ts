import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Quota queries (`-p /usage`) get no answer from the stand-ins below, and don't count as runs.
const SKIP_QUOTA = 'case "$1 $2" in "-p /usage") exit 0 ;; esac';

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
const events = (f) => fs.readFileSync(f, 'utf8').split('\n').map((l) => { try { return JSON.parse(l); } catch { return undefined; } }).filter(Boolean);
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

/** Starts the app-server stand-in for `fixtures` when the CLI is called as `codex app-server`. */
function appServer(dir: string, fixtures: string[]): string {
  const o = { dir, fixtures: fixtures.map((f) => resolve(__dirname, '../src/test/fixtures', f)) };
  writeFileSync(join(dir, 'app-server.js'), `const o = ${JSON.stringify(o)};
${APP_SERVER}`);
  return `if [ "$1" = "app-server" ]; then exec node "${join(dir, 'app-server.js')}"; fi`;
}
// Interactive print mode keeps stdin open for control replies until the final result.
const VERSION = 'if [ "$1" = "--version" ]; then echo "0.0.0-fake"; exit 0; fi';
/**
 * Reads the prompt. A Claude run that takes messages mid-turn (`--input-format stream-json`, P01S04C03) keeps stdin
 * open until its result, so there the first line is the whole prompt.
 */
const READ_STDIN = 'case " $* " in *" --input-format "*) read -r _ ;; *) cat > /dev/null ;; esac';
/** Replays "$f"; a fixture "x.jsonl" may come with "x.stderr" (printed to stderr) and "x.exit" (the exit code). */
const REPLAY = 'cat "$f"; s="${f%.jsonl}"; [ -f "$s.stderr" ] && cat "$s.stderr" >&2; [ -f "$s.exit" ] && exit "$(cat "$s.exit")"; exit 0';

/** A stand-in CLI that ignores its arguments and replays a recorded stream from fixtures/. */
export function fakeCli(fixture: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'harness-fake-'));
  const bin = join(dir, 'cli');
  writeFileSync(bin, `#!/bin/sh\n${VERSION}\n${SKIP_QUOTA}\n${appServer(dir, [fixture])}\n${READ_STDIN}\nf="${resolve(__dirname, '../src/test/fixtures', fixture)}"\n${REPLAY}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

/** A stand-in CLI that answers anything, quota queries included, with a recorded reply (stdin unread). */
export function fakeReplyCli(fixture: string): string {
  const bin = join(mkdtempSync(join(tmpdir(), 'harness-fake-')), 'cli');
  writeFileSync(bin, `#!/bin/sh\ncat "${resolve(__dirname, '../src/test/fixtures', fixture)}"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

/** Like fakeCli, but each run replays the next fixture (the last one repeats). `--version` doesn't count. */
export function fakeCliSeq(fixtures: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'harness-fake-'));
  const bin = join(dir, 'cli');
  const cases = fixtures.map((f, i) => `  ${i === fixtures.length - 1 ? '*' : i}) f="${resolve(__dirname, '../src/test/fixtures', f)}" ;;`).join('\n');
  writeFileSync(
    bin,
    [
      '#!/bin/sh',
      VERSION,
      SKIP_QUOTA,
      appServer(dir, fixtures),
      READ_STDIN,
      `n=$(cat "${dir}/count" 2>/dev/null || echo 0)`,
      `echo $((n + 1)) > "${dir}/count"`,
      'case $n in',
      cases,
      'esac',
      REPLAY,
      '',
    ].join('\n'),
  );
  chmodSync(bin, 0o755);
  return bin;
}
