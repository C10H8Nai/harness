import assert from 'node:assert/strict';
import test from 'node:test';
import { ClaudeAdapter, fitEffort, parseClaudeEfforts, parseClaudeModels } from '../core/agents/claude';

test('claude adapter: the model menu is what the CLI reports to the SDK, aliases and versions', async () => {
  // The reply to `{"type":"control_request","request":{"subtype":"initialize"}}`, shortened.
  const reply = {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'models',
      response: {
        claude_code_version: '2.1.332',
        models: [
          { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)' },
          { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
          { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2' },
          { value: 'claude-opus-4-8', resolvedModel: 'claude-opus-4-8', displayName: 'Opus 4.8' },
          { value: 'opus', resolvedModel: 'claude-opus-5-5' },
          { displayName: 'no value' },
        ],
      },
    },
  };
  assert.deepEqual(parseClaudeModels(reply), ['opus', 'fable', 'claude-opus-4-8'], 'in the CLI\'s order, once each, without "default"');

  assert.deepEqual(parseClaudeModels({ type: 'system', subtype: 'hook_started' }), [], 'the lines before the reply');
  assert.deepEqual(parseClaudeModels({ type: 'control_response', response: { subtype: 'error', error: 'unsupported' } }), []);
  assert.deepEqual(parseClaudeModels(undefined), []);

  // The same reply says which efforts a model takes: a run is given the nearest one it does.
  const efforts = parseClaudeEfforts({
    type: 'control_response',
    response: {
      response: {
        models: [
          { value: 'opus', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
          { value: 'claude-opus-4-6', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
          { value: 'claude-haiku-4-5-20251001', supportsThinkingOff: true },
        ],
      },
    },
  });
  assert.deepEqual(efforts['claude-opus-4-6'], ['low', 'medium', 'high', 'max']);
  assert.deepEqual(efforts['claude-haiku-4-5-20251001'], [], 'a model that takes no effort');
  assert.equal(fitEffort('xhigh', efforts.opus), 'xhigh');
  assert.equal(fitEffort('xhigh', efforts['claude-opus-4-6']), 'high', 'the strongest level below the one asked for');
  assert.equal(fitEffort('low', efforts['claude-haiku-4-5-20251001']), undefined, 'no --effort for a model without one');
  assert.equal(fitEffort('xhigh', undefined), 'xhigh', 'a model the CLI said nothing about: as before');

  const missing = new ClaudeAdapter(() => 'harness-test-no-such-cli');
  assert.deepEqual(await missing.listModels(), ['haiku', 'sonnet', 'opus', 'fable'], 'without the CLI the menu falls back to the aliases');
});
