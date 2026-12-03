// The CEO's names, colors and pictures for the agents: @mentions, name checks, prompts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { agentName, agentTitle, applyLookChange, cleanLook, initials, mentionLabel, nameProblem, rosterLine, setLooks } from '../core/appearance';
import { Orchestrator, handoffMentions, parseMentions, teamBrief } from '../core/orchestrator';
import { prompts } from '../core/prompts';
import { Router } from '../core/router';
import type { AgentAdapter, AgentId, RunRequest } from '../core/types';
import { setLocale, t } from '../i18n';

setLocale('en');

test('looks: an address is not a call, even right after Chinese text', () => {
  assert.deepEqual(parseMentions('寄到客服@team.example 就好'), { agents: [], all: false });
  assert.deepEqual(parseMentions('客服@codex.dev'), { agents: [], all: false });
  // A full stop after a name still calls.
  assert.deepEqual(parseMentions('交給 @codex. 謝謝'), { agents: ['codex'], all: false });
});

test('looks: CEO is the user’s tag in the chat, no agent can take it', () => {
  assert.deepEqual(nameProblem('codex', 'CEO', {}), { kind: 'reserved' });
  assert.deepEqual(nameProblem('codex', 'ceo', {}), { kind: 'reserved' });
  assert.deepEqual(cleanLook('codex', { name: 'CEO', aliases: ['Ceo', '栞'] }, {}), { aliases: ['栞'] });
});

test('looks: the user gets a name too; agents learn it and can’t take it', () => {
  const looks = { user: { name: '萘伊' }, codex: { name: '栞' } };
  assert.deepEqual(nameProblem('codex', '萘伊', looks), { kind: 'yours' });
  assert.deepEqual(nameProblem('user', '栞', looks), { kind: 'taken', by: 'codex' });
  assert.deepEqual(nameProblem('user', 'claude', looks), { kind: 'taken', by: 'claude' });
  assert.equal(nameProblem('user', 'Nai', looks), undefined);
  // No other names for the user, and CEO is what they are called anyway.
  assert.deepEqual(cleanLook('user', { name: '萘伊', aliases: ['Nai'], color: '#E06C75' }, looks), { name: '萘伊', color: '#e06c75' });
  assert.deepEqual(cleanLook('user', { name: 'ceo' }, looks), {});
  setLooks(looks);
  try {
    assert.match(teamBrief('claude', '/tmp/p'), /The user is the CEO, 萘伊:/);
    assert.deepEqual(parseMentions('@萘伊'), { agents: [], all: false });
  } finally {
    setLooks({});
  }
  assert.match(teamBrief('claude', '/tmp/p'), /The user is the CEO:/);
  // The moderator's questions go to the user by name.
  assert.match(prompts().synthesis('q', 'a', '萘伊'), /Questions for 萘伊/);
  assert.match(prompts().synthesis('q', 'a'), /Questions for the CEO/);
});

test('looks: the composer hint shows the names agents answer to now', () => {
  setLooks({ claude: { aliases: ['小克'] }, codex: { name: '栞Shiori', aliases: ['栞'] } });
  try {
    const labels = (['claude', 'codex', 'gemini'] as const).map((a) => mentionLabel(a));
    assert.deepEqual(labels, ['Claude', '栞Shiori', 'Gemini']);
    assert.equal(t().composer.autoPlaceholder(labels.map((n) => '@' + n)), 'A task for the team. @Claude, @栞Shiori, @Gemini to address one directly');
    assert.equal(mentionLabel('claude', '小克'), '小克');
    assert.deepEqual(parseMentions('@小克 好'), { agents: ['claude'], all: false });
    assert.match(rosterLine(), /Claude: @Claude @小克;/);
  } finally {
    setLooks({});
  }
});

test('looks: one change at a time, on top of the latest look', () => {
  const look = { name: '栞', aliases: ['Shiori'], avatar: 'codex-1.png' };
  // A color picked right after a rename keeps the new name: only the color travels.
  assert.deepEqual(applyLookChange('codex', look, { color: '#C586C0' }, {}), { ...look, color: '#c586c0' });
  assert.deepEqual(applyLookChange('codex', look, { addAlias: 'Sh' }, {}).aliases, ['Shiori', 'Sh']);
  assert.deepEqual(applyLookChange('codex', look, { removeAlias: 'Shiori' }, {}), { name: '栞', avatar: 'codex-1.png' });
  assert.deepEqual(applyLookChange('codex', { ...look, color: '#c586c0' }, { name: null, color: null }, {}), { aliases: ['Shiori'], avatar: 'codex-1.png' });
});

test('looks: a conversation that began under the old names hears the new ones once', async () => {
  const prompts: Partial<Record<AgentId, string[]>> = {};
  const fake = (id: AgentId): AgentAdapter => ({
    id,
    detect: async () => ({ id, installed: true }),
    run: async (req: RunRequest) => {
      (prompts[id] ??= []).push(req.prompt);
      return { ok: true, text: 'ok', sessionId: `${id}-session` };
    },
  });
  const adapters = { claude: fake('claude'), codex: fake('codex'), gemini: fake('gemini') };
  const defaults = require('../../package.json').contributes.configuration.properties;
  const router = new Router(
    () => ({ classifier: 'heuristic', affinity: defaults['harness.routing.affinity'].default, models: defaults['harness.models'].default, strengths: {} }),
    adapters,
    () => process.cwd(),
  );
  const orch = new Orchestrator({
    adapters,
    router,
    log: { info: () => {}, error: () => {} },
    cwd: () => process.cwd(),
    available: () => ['claude', 'codex', 'gemini'],
    limits: () => ({}),
    onLimits: () => {},
    onExhausted: () => {},
    onRunEnd: () => {},
    onChange: () => {},
    onSettled: () => {},
    maxIterations: () => 1,
    hasQueued: () => false,
    maxHandoffs: () => 0,
  });
  const prefs = { mode: 'auto', profile: 'eco', autonomy: 'readonly', autopilot: false } as const;
  try {
    await orch.send('@codex hi', prefs);
    setLooks({ codex: { name: '栞', aliases: ['Shiori'] } });
    await orch.send('@codex again', prefs);
    await orch.send('@codex once more', prefs);
    const [first, renamed, later] = prompts.codex ?? [];
    assert.doesNotMatch(first, /Names in this chat have changed/);
    assert.match(renamed, /Names in this chat have changed.*栞 \(Codex\): @栞 @Shiori @codex/);
    assert.doesNotMatch(later, /Names in this chat have changed/);
    // The user naming themselves is news too.
    setLooks({ user: { name: '萘伊' }, codex: { name: '栞', aliases: ['Shiori'] } });
    await orch.send('@codex hello', prefs);
    assert.match(prompts.codex!.at(-1)!, /Names in this chat have changed.*CEO = 萘伊/);
  } finally {
    setLooks({});
  }
});

test('looks: a renamed agent is called by its new names; the built-in ones keep working', () => {
  setLooks({ codex: { name: '栞', aliases: ['Shiori'] } });
  try {
    assert.deepEqual(parseMentions('@栞 妳覺得呢'), { agents: ['codex'], all: false });
    // CJK has no spaces: the name runs into the next words, or follows them.
    assert.deepEqual(parseMentions('@栞妳覺得呢'), { agents: ['codex'], all: false });
    assert.deepEqual(parseMentions('麻煩@栞看一下'), { agents: ['codex'], all: false });
    assert.deepEqual(parseMentions('@shiori, @Claude說得對嗎'), { agents: ['claude', 'codex'], all: false });
    assert.deepEqual(parseMentions('@codex'), { agents: ['codex'], all: false });
    // A Latin word that only starts with a name, and e-mail addresses, address no one.
    assert.deepEqual(parseMentions('@claudette admin@example.local'), { agents: [], all: false });
    assert.deepEqual(handoffMentions('交給妳了，@栞。\n> @gemini 引用不算'), { agents: ['codex'], all: false });
  } finally {
    setLooks({});
  }
  assert.deepEqual(parseMentions('@栞'), { agents: [], all: false });
});

test('looks: names must work as @names and not call someone else', () => {
  const looks = { codex: { name: '栞' } };
  assert.equal(nameProblem('gemini', '小雙', looks), undefined);
  assert.deepEqual(nameProblem('gemini', 'a b', looks), { kind: 'chars' });
  assert.deepEqual(nameProblem('gemini', 'x'.repeat(21), looks), { kind: 'long' });
  assert.deepEqual(nameProblem('gemini', 'Claude', looks), { kind: 'taken', by: 'claude' });
  assert.deepEqual(nameProblem('gemini', '栞', looks), { kind: 'taken', by: 'codex' });
  assert.deepEqual(nameProblem('gemini', 'ALL', looks), { kind: 'taken', by: 'all' });
  // An agent's own names don't block it.
  assert.equal(nameProblem('codex', '栞', looks), undefined);
  assert.equal(nameProblem('codex', 'Codex', looks), undefined);
});

test('looks: what the webview sends is cleaned before it is kept', () => {
  const others = { claude: { name: '玲奈' } };
  assert.deepEqual(
    cleanLook('codex', { name: ' 栞 ', aliases: ['Shiori', 'shiori', '玲奈', 'two words', '栞', ' Sh '], color: '#10A37F', avatar: '../../x' }, others),
    { name: '栞', aliases: ['Shiori', 'Sh'], color: '#10a37f' },
  );
  assert.deepEqual(cleanLook('codex', { name: 'Codex', color: 'red' }, others), { name: 'Codex' });
});

test('looks: saving the default agent name retains it and keeps nicknames optional', () => {
  const renamed = { name: '編修官', aliases: ['小克'] };
  const saved = applyLookChange('claude', renamed, { name: 'Claude' }, { claude: renamed });
  assert.deepEqual(saved, { name: 'Claude', aliases: ['小克'] });
  setLooks(JSON.parse(JSON.stringify({ claude: saved, gemini: { name: 'Gemini' } })));
  try {
    assert.equal(agentName('claude'), 'Claude');
    assert.equal(mentionLabel('claude'), 'Claude');
    assert.equal(initials('gemini', 'Gm'), 'Gm');
    assert.deepEqual(handoffMentions('@小克 幫忙'), { agents: ['claude'], all: false });
    assert.deepEqual(parseMentions('@Claude'), { agents: ['claude'], all: false });
  } finally {
    setLooks({});
  }
});

test('looks: the chat and the prompts use the new name, and say who is behind it', () => {
  setLooks({ codex: { name: '栞' }, gemini: { name: 'Nova' } });
  try {
    assert.equal(agentName('codex'), '栞');
    assert.equal(agentTitle('codex'), '栞 (Codex)');
    assert.equal(agentTitle('claude'), 'Claude');
    assert.equal(initials('codex', 'Cx'), '栞');
    assert.equal(initials('gemini', 'Gm'), 'No');
    assert.equal(initials('claude', 'Cl'), 'Cl');
    const brief = teamBrief('codex', '/tmp/p');
    assert.match(brief, /You are 栞 \(Codex\)/);
    assert.match(brief, /Your colleagues: Claude, Nova \(Gemini\)/);
  } finally {
    setLooks({});
  }
});
