import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Quota queries (`-p /usage`, `codex app-server`) get no answer from the stand-ins below,
// and don't count as runs.
const SKIP_QUOTA = 'case "$1 $2" in "-p /usage" | app-server*) exit 0 ;; esac';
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
  const bin = join(mkdtempSync(join(tmpdir(), 'harness-fake-')), 'cli');
  writeFileSync(bin, `#!/bin/sh\n${VERSION}\n${SKIP_QUOTA}\n${READ_STDIN}\nf="${resolve(__dirname, '../src/test/fixtures', fixture)}"\n${REPLAY}\n`);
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
