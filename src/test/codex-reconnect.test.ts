import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { CodexAdapter } from '../core/agents/codex';
import type { AgentEvent } from '../core/types';
import { fakeCli } from './helpers';

const reconnect = { type: 'error', message: 'Reconnecting... 2/5 (Selected model is at capacity. Please try a different model.)' };
const answer = { type: 'item.completed', item: { type: 'agent_message', id: 'answer', text: 'Recovered answer' } };
const completed = { type: 'turn.completed', usage: { input_tokens: 30, output_tokens: 4 } };

async function replay(t: TestContext, records: object[], exitCode = 0) {
  const cwd = mkdtempSync(join(tmpdir(), 'harness-codex-reconnect-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // The records as a recorded `codex exec` run, which the app-server stand-in plays as one turn (P01S04C07); a run
  // that never ends its turn quits the server with this exit code.
  const fixture = join(cwd, 'turn.jsonl');
  writeFileSync(fixture, records.map((record) => JSON.stringify(record)).join('\n'));
  writeFileSync(join(cwd, 'turn.exit'), String(exitCode));
  const bin = fakeCli(fixture);
  const events: AgentEvent[] = [];
  const outcome = await new CodexAdapter(() => bin).run(
    { cwd, prompt: 'test', autonomy: 'readonly', ephemeral: true },
    // The thread ID comes first on the app server; these tests look at what follows it.
    (event) => event.kind !== 'session' && events.push(event),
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
