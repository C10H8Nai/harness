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
// Quota queries (\`-p /usage\`, \`codex app-server\`) and Claude's model list (\`-p --input-format …\`) get no answer
// and don't count as runs.
if (o.quota && (args[0] === 'app-server' || (args[0] === '-p' && (args[1] === '/usage' || args[1] === '--input-format')))) process.exit(0);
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
