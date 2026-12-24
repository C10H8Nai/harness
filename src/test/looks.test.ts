// The CEO's names, colors and pictures for the agents: @mentions, name checks, prompts.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addressed,
  agentName,
  agentTitle,
  applyLookChange,
  cleanLook,
  initials,
  mentionLabel,
  nameProblem,
  rosterKey,
  rosterLine,
  setLooks,
  titleProblem,
  userName,
  type AgentLook,
} from '../core/appearance';
import { handoffMentions, parseMentions } from '../core/mentions';
import { Orchestrator } from '../core/orchestrator';
import { standingRules } from '../core/prompts/assemble';
import { prompts } from '../core/prompts';
import { Router } from '../core/router';
import type { AgentAdapter, AgentId, RunRequest } from '../core/types';
import { setLocale, t, teamStatusLabel } from '../i18n';

setLocale('en');


/** Claude's standing rules next to one colleague, with the user's name as the looks give it. */
const brief = () => standingRules({ self: 'Claude', user: userName(), team: [{ id: 'codex', name: 'Codex', askable: false }] });
test('looks: an address is not a call, even right after Chinese text', () => {
  assert.deepEqual(parseMentions('寄到客服@team.example 就好'), { agents: [], all: false });
  assert.deepEqual(parseMentions('客服@codex.dev'), { agents: [], all: false });
  // A full stop after a name still calls.
  assert.deepEqual(parseMentions('交給 @codex. 謝謝'), { agents: ['codex'], all: false });
});

test('looks: CEO is the user’s tag in the chat, no agent can take it', () => {
  assert.deepEqual(nameProblem('codex', 'CEO', {}), { kind: 'reserved', title: 'CEO' });
  assert.deepEqual(nameProblem('codex', 'ceo', {}), { kind: 'reserved', title: 'CEO' });
  assert.deepEqual(cleanLook('codex', { name: 'CEO', aliases: ['Ceo', '助手'] }, {}), { aliases: ['助手'] });
});

test('looks: the user gets a name too; agents learn it and can’t take it', () => {
  const looks = { user: { name: 'A' }, codex: { name: '助手' } };
  assert.deepEqual(nameProblem('codex', 'A', looks), { kind: 'yours' });
  assert.deepEqual(nameProblem('user', '助手', looks), { kind: 'taken', by: 'codex' });
  assert.deepEqual(nameProblem('user', 'claude', looks), { kind: 'taken', by: 'claude' });
  assert.equal(nameProblem('user', 'UserA', looks), undefined);
  // No other names for the user, and CEO is what they are called anyway.
  assert.deepEqual(cleanLook('user', { name: 'A', aliases: ['UserA'], color: '#E06C75' }, looks), { name: 'A', color: '#e06c75' });
  assert.deepEqual(cleanLook('user', { name: 'ceo' }, looks), {});
  // Once they pick a title, CEO is no longer what they are called, and a name of ceo is theirs to keep.
  assert.deepEqual(cleanLook('user', { name: 'ceo', title: 'Editor' }, looks), { name: 'ceo', title: 'Editor' });
  setLooks(looks);
  try {
    assert.match(brief(), /The user is the CEO, A:/);
    assert.deepEqual(parseMentions('@A'), { agents: [], all: false });
  } finally {
    setLooks({});
  }
  assert.match(brief(), /The user is the CEO:/);
  // The moderator's questions go to the user by name.
  assert.match(prompts().synthesis('q', 'a', 'A'), /Questions for A/);
  assert.match(prompts().synthesis('q', 'a'), /Questions for the CEO/);
});

test('looks: the user picks a title; cleared, their name stands in, then a plain word', () => {
  // Never set: CEO, word for word as before.
  assert.deepEqual(addressed({}), { kind: 'default' });
  assert.equal(prompts().parallelNote(['Claude', 'Codex']), '\n(The CEO addressed this message to Claude, Codex: they reply in parallel.)');
  assert.equal(t().notices.stopQueued, 'the CEO has a new message, it goes first.');
  assert.match(prompts().lead('x', 'r'), /^\[CEO\] : x\n\nThe CEO gave this/);
  const cases: [AgentLook, string, RegExp][] = [
    [{ name: 'A', title: '老闆' }, '老闆', /The user is 老闆, A:/],
    [{ name: 'A', title: '' }, 'A', /The user is A:/],
    [{ title: '' }, 'User', /The user sets tasks and makes decisions\./],
  ];
  for (const [user, tag, identity] of cases) {
    setLooks({ user });
    try {
      const rules = brief();
      assert.equal(prompts().userTag, tag);
      assert.match(rules, identity);
      assert.ok(prompts().lead('x', 'r').startsWith(`[${tag}] : x`));
      assert.doesNotMatch(rules + prompts().lead('x', 'r') + prompts().synthesis('q', 'a', user.name) + prompts().stronger + t().notices.stopQueued, /CEO/);
    } finally {
      setLooks({});
    }
  }
  setLooks({ user: { name: 'A', title: '老闆' } });
  try {
    assert.match(prompts().synthesis('q', 'a', 'A'), /Questions for 老闆\*\*/);
    assert.equal(t().notices.stopQueued, '老闆 has a new message, it goes first.');
    assert.match(rosterLine(), /^老闆 = A; /);
    assert.deepEqual(parseMentions('@老闆 請決定'), { agents: [], all: false });
    // A blocked report keeps whom it waited for; one from before titles reads as it always did.
    assert.equal(teamStatusLabel({ status: 'blocked', reason: '', who: 'Boss' }), 'Boss’s decision needed');
    assert.equal(teamStatusLabel({ status: 'blocked', reason: '' }), 'CEO decision needed');
    setLocale('ru');
    assert.match(prompts().lead('x', 'r'), /^\[老闆\] : x\n\n老闆 поручил/);
    // Outside the nominative a custom title follows a declined noun, as written.
    assert.match(prompts().synthesis('q', 'a'), /Вопросы к пользователю «老闆»/);
    assert.match(t().notices.stopQueued, /^у пользователя «老闆» новое сообщение/);
    assert.equal(teamStatusLabel({ status: 'blocked', reason: '', who: 'Анна' }), 'Нужно решение пользователя «Анна»');
    setLooks({ user: { title: '' } });
    assert.equal(prompts().userTag, 'Пользователь');
    assert.match(prompts().synthesis('q', 'a'), /Вопросы к пользователю\*\*/);
    assert.match(t().notices.stopQueued, /^у пользователя новое сообщение/);
    // The rename notice names the user's tag even with no name, and the language behind it.
    assert.match(rosterLine(prompts().userTag), /^Пользователь; /);
    assert.notEqual(rosterKey(undefined, 'User'), rosterKey(undefined, 'Пользователь'));
    // Chinese leaves a space only between Han characters and a Latin word.
    setLocale('zh-tw');
    assert.equal(prompts().userTag, '使用者');
    assert.match(prompts().synthesis('q', 'a'), /\*\*給使用者的問題\*\*/);
    setLooks({ user: { name: 'A', title: '老闆' } });
    assert.match(brief(), /使用者是老闆（A），由他交辦任務/);
    assert.match(brief(), /內容是老闆很可能接著送出/);
    assert.equal(t().notices.stopQueued, '老闆有新訊息，優先處理。');
    assert.equal(teamStatusLabel({ status: 'blocked', reason: '', who: 'Project Lead' }), '需要 Project Lead 決定');
    setLooks({ user: { title: 'Project Lead' } });
    assert.match(brief(), /內容是 Project Lead 很可能接著送出/);
  } finally {
    setLocale('en');
    setLooks({});
  }

  // The title can't break the tag, call someone, or be taken by an agent; CEO and User stay kept for the user.
  const looks = { user: { name: 'A', title: '老闆' }, codex: { name: '助手' } };
  assert.deepEqual(nameProblem('claude', '老闆', looks), { kind: 'reserved', title: '老闆' });
  assert.deepEqual(nameProblem('claude', 'CEO', looks), { kind: 'reserved', title: 'CEO' });
  assert.deepEqual(nameProblem('claude', 'user', looks), { kind: 'reserved', title: 'User' });
  assert.deepEqual(titleProblem('老[闆]', looks), { kind: 'titleChars' });
  assert.deepEqual(titleProblem('x'.repeat(21), looks), { kind: 'long' });
  assert.deepEqual(titleProblem('助手', looks), { kind: 'taken', by: 'codex' });
  assert.deepEqual(titleProblem('all', looks), { kind: 'taken', by: 'all' });
  assert.equal(titleProblem('Project Lead', looks), undefined);
  // Cleared on purpose is kept apart from never set; a title that can't be used leaves the old one.
  assert.deepEqual(applyLookChange('user', { name: 'A' }, { title: '' }, looks), { name: 'A', title: '' });
  assert.deepEqual(applyLookChange('user', { title: '老闆' }, { title: 'Claude' }, looks), { title: '老闆' });
  assert.deepEqual(applyLookChange('user', { title: '老闆' }, { title: null }, looks), {});
  assert.notEqual(rosterKey({ user: { name: 'A' } }), rosterKey({ user: { name: 'A', title: '老闆' } }));
  // An agent named User from before stays reachable: clearing the title or the name onto it is refused.
  const old = { user: { title: 'Editor' }, codex: { name: 'User' } };
  assert.deepEqual(titleProblem('', old), { kind: 'taken', by: 'codex' });
  assert.deepEqual(applyLookChange('user', { title: 'Editor' }, { title: '' }, old), { title: 'Editor' });
  const named = { user: { name: 'A', title: '' }, codex: { name: 'User' } };
  assert.deepEqual(applyLookChange('user', named.user, { name: null }, named), named.user);

  // An @ that spells out the whole title calls the user, even where an agent's name begins it.
  setLooks({ user: { title: 'Claude Code' }, codex: { name: '小林' } });
  try {
    assert.deepEqual(parseMentions('@Claude Code 請決定，@codex 先查'), { agents: ['codex'], all: false });
    assert.deepEqual(parseMentions('@claude 看一下'), { agents: ['claude'], all: false });
    setLooks({ user: { title: '小林老師' }, codex: { name: '小林' } });
    assert.deepEqual(parseMentions('@小林老師 請決定'), { agents: [], all: false });
    assert.deepEqual(parseMentions('@小林 看一下'), { agents: ['codex'], all: false });
  } finally {
    setLooks({});
  }
});

test('looks: the composer hint shows the names agents answer to now', () => {
  setLooks({ claude: { aliases: ['編輯'] }, codex: { name: '助手GPT', aliases: ['助手'] } });
  try {
    const labels = (['claude', 'codex', 'gemini'] as const).map((a) => mentionLabel(a));
    assert.deepEqual(labels, ['Claude', '助手GPT', 'Gemini']);
    assert.equal(t().composer.autoPlaceholder(labels.map((n) => '@' + n)), 'A task for the team. @Claude, @助手GPT, @Gemini to address one directly');
    assert.equal(t().composer.autoPlaceholder([]), 'A task for the team');
    assert.equal(mentionLabel('claude', '編輯'), '編輯');
    assert.deepEqual(parseMentions('@編輯 好'), { agents: ['claude'], all: false });
    assert.match(rosterLine(), /Claude: @Claude @編輯;/);
  } finally {
    setLooks({});
  }
});

test('looks: one change at a time, on top of the latest look', () => {
  const look = { name: '助手', aliases: ['GPT'], avatar: 'codex-1.png' };
  // A color picked right after a rename keeps the new name: only the color travels.
  assert.deepEqual(applyLookChange('codex', look, { color: '#C586C0' }, {}), { ...look, color: '#c586c0' });
  assert.deepEqual(applyLookChange('codex', look, { addAlias: 'GP' }, {}).aliases, ['GPT', 'GP']);
  assert.deepEqual(applyLookChange('codex', look, { removeAlias: 'GPT' }, {}), { name: '助手', avatar: 'codex-1.png' });
  assert.deepEqual(applyLookChange('codex', { ...look, color: '#c586c0' }, { name: null, color: null }, {}), { aliases: ['GPT'], avatar: 'codex-1.png' });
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
    setLooks({ codex: { name: '助手', aliases: ['GPT'] } });
    await orch.send('@codex again', prefs);
    await orch.send('@codex once more', prefs);
    const [first, renamed, later] = prompts.codex ?? [];
    assert.doesNotMatch(first, /Names in this chat have changed/);
    assert.match(renamed, /Names in this chat have changed.*助手 \(Codex\): @助手 @GPT @codex/);
    assert.doesNotMatch(later, /Names in this chat have changed/);
    // The user naming themselves is news too.
    setLooks({ user: { name: 'A' }, codex: { name: '助手', aliases: ['GPT'] } });
    await orch.send('@codex hello', prefs);
    assert.match(prompts.codex!.at(-1)!, /Names in this chat have changed.*CEO = A/);
    // A title alone is news too, once. From then on the chat tags the user by it; their own words stay as they are.
    setLooks({ user: { name: 'A', title: '老闆' }, codex: { name: '助手', aliases: ['GPT'] } });
    await orch.send('@codex 請搜尋 CEO.md', prefs);
    await orch.send('@codex 謝謝', prefs);
    const [titled, after] = prompts.codex!.slice(-2);
    assert.match(titled, /Names in this chat have changed.*老闆 = A/);
    assert.match(titled, /\[老闆\] : @codex 請搜尋 CEO\.md/);
    assert.doesNotMatch(titled.replace('CEO.md', ''), /CEO/);
    assert.doesNotMatch(after, /Names in this chat have changed/);
    // A colleague reading the chat for the first time sees the same tag on every message of the user's.
    await orch.send('@claude 你也看看', prefs);
    assert.match(prompts.claude!.at(-1)!, /\[老闆\] : @codex 請搜尋 CEO\.md/);
    assert.doesNotMatch(prompts.claude!.at(-1)!, /\[CEO\]/);
  } finally {
    setLooks({});
  }
});

test('looks: a renamed agent is called by its new names; the built-in ones keep working', () => {
  setLooks({ codex: { name: '助手', aliases: ['GPT'] } });
  try {
    assert.deepEqual(parseMentions('@助手 怎麼看'), { agents: ['codex'], all: false });
    // CJK has no spaces: the name runs into the next words, or follows them.
    assert.deepEqual(parseMentions('@助手怎麼看'), { agents: ['codex'], all: false });
    assert.deepEqual(parseMentions('麻煩@助手看一下'), { agents: ['codex'], all: false });
    assert.deepEqual(parseMentions('@gpt, @Claude說得對嗎'), { agents: ['claude', 'codex'], all: false });
    assert.deepEqual(parseMentions('@codex'), { agents: ['codex'], all: false });
    // A Latin word that only starts with a name, and e-mail addresses, address no one.
    assert.deepEqual(parseMentions('@claudette admin@example.local'), { agents: [], all: false });
    assert.deepEqual(handoffMentions('交給你了，@助手。\n> @gemini 引用不算'), { agents: ['codex'], all: false });
  } finally {
    setLooks({});
  }
  assert.deepEqual(parseMentions('@助手'), { agents: [], all: false });
});

test('looks: names must work as @names and not call someone else', () => {
  const looks = { codex: { name: '助手' } };
  assert.equal(nameProblem('gemini', '分析員', looks), undefined);
  assert.deepEqual(nameProblem('gemini', 'a b', looks), { kind: 'chars' });
  assert.deepEqual(nameProblem('gemini', 'x'.repeat(21), looks), { kind: 'long' });
  assert.deepEqual(nameProblem('gemini', 'Claude', looks), { kind: 'taken', by: 'claude' });
  assert.deepEqual(nameProblem('gemini', '助手', looks), { kind: 'taken', by: 'codex' });
  assert.deepEqual(nameProblem('gemini', 'ALL', looks), { kind: 'taken', by: 'all' });
  // An agent's own names don't block it.
  assert.equal(nameProblem('codex', '助手', looks), undefined);
  assert.equal(nameProblem('codex', 'Codex', looks), undefined);
});

test('looks: what the webview sends is cleaned before it is kept', () => {
  const others = { claude: { name: '審查員' } };
  assert.deepEqual(
    cleanLook('codex', { name: ' 助手 ', aliases: ['GPT', 'gpt', '審查員', 'two words', '助手', ' GP '], color: '#10A37F', avatar: '../../x' }, others),
    { name: '助手', aliases: ['GPT', 'GP'], color: '#10a37f' },
  );
  assert.deepEqual(cleanLook('codex', { name: 'Codex', color: 'red' }, others), { name: 'Codex' });
});

test('looks: saving the default agent name retains it and keeps nicknames optional', () => {
  const renamed = { name: '編修官', aliases: ['編輯'] };
  const saved = applyLookChange('claude', renamed, { name: 'Claude' }, { claude: renamed });
  assert.deepEqual(saved, { name: 'Claude', aliases: ['編輯'] });
  setLooks(JSON.parse(JSON.stringify({ claude: saved, gemini: { name: 'Gemini' } })));
  try {
    assert.equal(agentName('claude'), 'Claude');
    assert.equal(mentionLabel('claude'), 'Claude');
    assert.equal(initials('gemini', 'Gm'), 'Gm');
    assert.deepEqual(handoffMentions('@編輯 幫忙'), { agents: ['claude'], all: false });
    assert.deepEqual(parseMentions('@Claude'), { agents: ['claude'], all: false });
  } finally {
    setLooks({});
  }
});

test('looks: the chat and the prompts use the new name, and say who is behind it', () => {
  setLooks({ codex: { name: '助手' }, gemini: { name: 'Nova' } });
  try {
    assert.equal(agentName('codex'), '助手');
    assert.equal(agentTitle('codex'), '助手 (Codex)');
    assert.equal(agentTitle('claude'), 'Claude');
    assert.equal(initials('codex', 'Cx'), '助');
    assert.equal(initials('gemini', 'Gm'), 'No');
    assert.equal(initials('claude', 'Cl'), 'Cl');
    // The roster gives each name with the ID behind it (P01S27 D2 A02).
    const rules = standingRules({ self: agentName('codex'), team: (['claude', 'gemini'] as const).map((id) => ({ id, name: agentName(id), askable: false })) });
    assert.match(rules, /^Your name in this chat is 助手\./);
    assert.match(rules, /\n- Claude \(claude\)\n- Nova \(gemini\)\n/);
  } finally {
    setLooks({});
  }
});
