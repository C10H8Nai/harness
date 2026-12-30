import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * esbuild puts this first in every test file. What a test file creates in the temp folder, and what the processes it
 * starts create there, goes into one folder. It is deleted when the file passes and kept when it fails.
 */
const root = mkdtempSync(join(tmpdir(), 'harness-tests-'));
process.env.TEMP = process.env.TMP = process.env.TMPDIR = root;
process.on('exit', (code) => {
  if (code) return console.error(`Test files are kept in ${root}`);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (e) {
    console.error(`Test files could not be deleted from ${root}: ${(e as Error).message}`);
  }
});
