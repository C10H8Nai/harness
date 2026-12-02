import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { CodexAdapter } from '../core/agents/codex';
import type { AgentEvent } from '../core/types';

const reconnect = { type: 'error', message: 'Reconnecting... 2/5 (Selected model is at capacity. Please try a different model.)' };
const answer = { type: 'item.completed', item: { type: 'agent_message', id: 'answer', text: 'Recovered answer' } };
const completed = { type: 'turn.completed', usage: { input_tokens: 30, output_tokens: 4 } };

async function replay(t: TestContext, records: object[], exitCode = 0) {
  const cwd = mkdtempSync(join(tmpdir(), 'harness-codex-reconnect-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // 用 Node 執行測試目錄內的 exec 腳本，在 Windows 和 Linux 都能重播 CLI 輸出。
  const jsonl = records.map((record) => JSON.stringify(record)).join('\n');
  writeFileSync(join(cwd, 'exec'), `console.log(${JSON.stringify(jsonl)}); process.exitCode = ${exitCode};`);
  const events: AgentEvent[] = [];
  const outcome = await new CodexAdapter(() => process.execPath).run(
    { cwd, prompt: 'test', autonomy: 'readonly', ephemeral: true },
    (event) => events.push(event),
    new AbortController().signal,
  );
  return { outcome, events };
}

test('codex accepts a completed answer after a capacity retry', async (t) => {
  const { outcome } = await replay(t, [reconnect, answer, completed]);
  assert.ok(outcome.ok, outcome.error);
  assert.equal(outcome.text, 'Recovered answer');
  assert.equal(outcome.usage?.output, 4);
});

test('codex streams the reconnect notice before the answer', async (t) => {
  const network = { type: 'error', message: 'Reconnecting... 1/5 (stream disconnected)' };
  const { events } = await replay(t, [network, reconnect, answer, completed]);
  assert.deepEqual(events[0], { kind: 'reconnecting', message: network.message });
  assert.deepEqual(events[1], { kind: 'reconnecting', message: 'Model at capacity. Reconnecting (2/5)…' });
  assert.equal(events[2]?.kind, 'text');
});

test('codex reports the terminal error when a retry fails after partial output', async (t) => {
  const { outcome } = await replay(t, [reconnect, answer, { type: 'turn.failed', error: { message: 'Retries exhausted' } }], 1);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error, 'Retries exhausted');
});

test('codex keeps the retry diagnostic when the stream ends without a completed turn', async (t) => {
  const { outcome } = await replay(t, [answer, reconnect]);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error, reconnect.message);
});
