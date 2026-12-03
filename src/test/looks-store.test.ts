// The looks file shared by VS Code windows: several processes saving at the same moment keep each other's changes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AgentId } from '../core/types';
import { LookStore } from '../host/looks';

const SAVES = 60;

// This file doubles as the "other window": run with LOOKS_WORKER it only saves, as fast as it can.
if (process.env.LOOKS_WORKER) {
  const [dir, agent, startAt] = process.env.LOOKS_WORKER.split('|');
  const store = new LookStore(dir, undefined, () => {});
  void (async () => {
    while (Date.now() < Number(startAt)) await new Promise((r) => setTimeout(r, 1));
    for (let i = 1; i <= SAVES; i++) await store.update(agent as AgentId, (look) => ({ ...look, aliases: [...(look.aliases ?? []), `n${i}`] }));
    store.dispose();
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else {
  test('looks file: two windows saving at the same moment both keep every change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-looks-'));
    const startAt = Date.now() + 500;
    const window = (agent: AgentId) =>
      new Promise<{ code: number | null; err: string }>((resolve) => {
        const child = spawn(process.execPath, [__filename], { env: { ...process.env, NODE_TEST_CONTEXT: undefined, LOOKS_WORKER: `${dir}|${agent}|${startAt}` } });
        let err = '';
        child.stderr.on('data', (d) => (err += d));
        child.on('exit', (code) => resolve({ code, err }));
      });
    const results = await Promise.all([window('codex'), window('gemini')]);
    for (const r of results) assert.equal(r.code, 0, r.err);
    const looks = JSON.parse(readFileSync(join(dir, 'looks.json'), 'utf8'));
    assert.equal(looks.codex?.aliases?.length, SAVES, 'every save from the first window is there');
    assert.equal(looks.gemini?.aliases?.length, SAVES, 'every save from the second window is there');
  });
}
