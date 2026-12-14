import assert from 'node:assert/strict';
import test from 'node:test';
import { GeminiAdapter } from '../core/agents/gemini';
import { geminiEffortFlag } from '../core/geminiModels';
import type { Prefs } from '../core/types';
import { geminiCard } from '../webview/geminiCard';

const models = ['gemini-neon-xhigh', 'gemini-neon-medium', 'gemini-neon-low', 'gemini-carbon-high', 'gemini-carbon-low', 'gemini-pro-orchestrator'];
const prefs: Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: true, models: { gemini: models[0], codex: 'other' } };
const tier = { model: 'gemini-carbon-low', effort: 'low' } as const;
const route = (p: Prefs) => new GeminiAdapter(() => '').chooseModel({ tier, pinned: p.models?.gemini, pinnedEffort: p.efforts?.gemini, models });

test('the old Neon xhigh pin opens at xhigh and overrides a low tier', () => {
  const card = geminiCard(models, prefs);
  assert.deepEqual(card.families, ['gemini-neon', 'gemini-carbon', 'gemini-pro-orchestrator']);
  assert.deepEqual(card.levels, ['low', 'medium', 'xhigh']);
  assert.equal(card.family, 'gemini-neon');
  assert.equal(card.effort, 'xhigh');
  assert.deepEqual(route(prefs), { model: 'gemini-neon-xhigh', effort: 'xhigh' });
  assert.equal(geminiEffortFlag(route(prefs).model, models), false);
  assert.deepEqual(route(card.chooseEffort(undefined)), { model: 'gemini-neon-low', effort: 'low' });
  assert.deepEqual(route(card.chooseEffort('medium')), { model: 'gemini-neon-medium', effort: 'medium' });
});

test('changing families and pinning effort with Auto use advertised variants', () => {
  const carbon = geminiCard(models, prefs).chooseFamily('gemini-carbon');
  assert.equal(carbon.models?.codex, 'other');
  assert.equal(carbon.efforts?.gemini, undefined);
  assert.deepEqual(geminiCard(models, carbon).levels, ['low', 'high']);
  const auto = geminiCard(models, prefs).chooseFamily(undefined);
  assert.deepEqual(route(auto), { model: 'gemini-carbon-high', effort: 'high' });
  const plain = geminiCard(models, prefs).chooseFamily('gemini-pro-orchestrator');
  assert.deepEqual(geminiCard(models, plain).levels, []);
  assert.equal(route(plain).model, 'gemini-pro-orchestrator');
  assert.equal(geminiEffortFlag(route(plain).model, models), false);
  assert.equal(geminiEffortFlag('custom-bare-model', []), true);
});
