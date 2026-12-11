import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fakeCli, fakeCliSeq, fakeReplyCli } from './helpers';
import { ClaudeAdapter, parseClaudeCommands, parseClaudeLimits, parseClaudeUsage, readCompaction } from '../core/agents/claude';
import { CodexAdapter, parseCodexModels, parseCodexRateLimits, parseCodexSkills, readCodexCompaction } from '../core/agents/codex';
import { GeminiAdapter, agyError, outsideDirs, parseAgyModels } from '../core/agents/gemini';
import { resolveLocale, setLocale, t } from '../i18n';
import { Orchestrator, discussionTier, handoffMentions, newConversation, parseMentions, teamBrief } from '../core/orchestrator';
import { nullLogger } from '../core/proc';
import { parsePlan, parseStatus, stripPlanBlock } from '../core/plan';
import { exhaustedUntil, quotaError } from '../core/quota';
import { Router, effectiveUsage, heuristicAssessment, isSmallTalk, quotaPenalty, shiftTier, type RouteContext, type RouterConfig } from '../core/router';
import { parseNativeCommand, type AgentAdapter, type AgentEvent, type AgentId, type AgentLimits, type AgentSession, type Autonomy, type NativeCommand, type Prefs } from '../core/types';

const pkg = require('../../package.json');
const props = pkg.contributes.configuration.properties;
const config: RouterConfig = {
  classifier: 'heuristic',
  affinity: props['harness.routing.affinity'].default,
  models: props['harness.models'].default,
  strengths: props['harness.strengths'].default,
};
const router = new Router(() => config, {} as never, () => tmpdir());
const ctx = (limits: Partial<Record<AgentId, AgentLimits>> = {}) => ({ available: ['claude', 'codex'] as AgentId[], limits, busy: new Set<AgentId>() });
const now = () => Math.floor(Date.now() / 1000);

test('mentions: latin and cyrillic aliases; emails are not mentions', () => {
  assert.deepEqual(parseMentions('@claude и @кодекс, гляньте'), { agents: ['claude', 'codex'], all: false });
  assert.deepEqual(parseMentions('@все обсудим'), { agents: [], all: true });
  assert.deepEqual(parseMentions('пиши на team@codex.dev'), { agents: [], all: false });
});

test('handoff mentions: an agent addresses colleagues in prose, not in code or quotes', () => {
  const reply = ['Готово.', '```sh\n@gemini run\n```', '> @claude, как просил CEO', '## @Codex: проверь `src/a.ts`'].join('\n');
  assert.deepEqual(handoffMentions(reply), { agents: ['codex'], all: false });
  assert.deepEqual(handoffMentions('`@claude`, `@gemini` — изучите документ'), { agents: ['claude', 'gemini'], all: false });
  assert.deepEqual(handoffMentions('пакет @nuxt/ui и admin@example.local'), { agents: [], all: false });
});

test('heuristics: tier, domain, change intent', () => {
  assert.equal(heuristicAssessment('что это за проект?').tier, 'trivial');
  assert.ok(isSmallTalk('спасибо!'));
  assert.ok(!isSmallTalk('ок, добавь тесты'));
  assert.equal(heuristicAssessment('Спроектируй архитектуру модуля оплаты и миграцию данных').tier, 'hard');
  assert.equal(heuristicAssessment('вопрос критический, ты можешь продолжать свою часть работы или нет?').tier, 'critical');
  assert.equal(heuristicAssessment('это не критично, глянь когда будет время').tier, 'trivial');
  const ui = heuristicAssessment('добавь кнопку логина на главную страницу');
  assert.deepEqual([ui.tier, ui.domain, ui.needsChanges], ['standard', 'frontend', true]);
  assert.equal(heuristicAssessment('Предложи SEO стратегию и рекламу для запуска продукта').domain, 'marketing');
  assert.ok(heuristicAssessment('можете начинать, роли распределите сами').team);
  assert.ok(!heuristicAssessment('добавь роли пользователей в админку').team);
});

test('heuristics: english', () => {
  assert.equal(heuristicAssessment('what is this project?').tier, 'trivial');
  assert.ok(isSmallTalk('thanks!'));
  assert.ok(!isSmallTalk('ok, add tests'));
  assert.equal(heuristicAssessment('Design the architecture of the payment module and the data migration').tier, 'hard');
  assert.equal(heuristicAssessment('this is a critical question: can you keep working on your part?').tier, 'critical');
  assert.equal(heuristicAssessment('this is not critical, take a look when you have time').tier, 'trivial');
  const ui = heuristicAssessment('add a login button to the home page');
  assert.deepEqual([ui.tier, ui.domain, ui.needsChanges], ['standard', 'frontend', true]);
  assert.equal(heuristicAssessment('Suggest an SEO strategy and an advertising campaign for the launch').domain, 'marketing');
  assert.ok(heuristicAssessment('go ahead, split the work among yourselves').team);
  assert.ok(!heuristicAssessment('add user roles to the admin panel').team);
});

test('i18n: the locale follows the setting or VS Code; prompts, strengths and labels switch with it', () => {
  assert.equal(resolveLocale('auto', 'ru'), 'ru');
  assert.equal(resolveLocale('auto', 'en-US'), 'en');
  assert.equal(resolveLocale('auto', 'de'), 'en');
  assert.equal(resolveLocale('ru', 'en'), 'ru');
  assert.equal(resolveLocale(undefined, 'en'), 'en');

  assert.match(teamBrief('codex', '/p'), /^You are Codex, a member/);
  assert.match(router.roster(ctx()), /- Claude \(agent: "claude"\): architecture and complex .* Subscription limit used: 0%\./);
  const custom = new Router(() => ({ ...config, strengths: { codex: 'only tests' } }), {} as never, () => tmpdir());
  assert.match(custom.roster(ctx()), /"codex"\): only tests /);
  assert.match(custom.roster(ctx()), /"claude"\): architecture and complex/);

  setLocale('ru');
  try {
    assert.match(teamBrief('codex', '/p'), /^Ты — Codex, участник/);
    assert.match(router.roster(ctx()), /архитектура и сложные .* Лимит подписки израсходован на 0%\./);
    assert.equal(heuristicAssessment('').reason, 'эвристика по тексту');
  } finally {
    setLocale('en');
  }
  assert.equal(heuristicAssessment('').reason, 'text heuristics');
});

test('team plan: parsed, sanitised, hidden from the chat', () => {
  const text = [
    'Подход: бэкенд — Codex.',
    '```team-plan',
    JSON.stringify({
      tasks: [
        { id: 'a', title: 'API', agent: 'codex', domain: 'code', tier: 'hard', task: 'сделай API', dependsOn: ['b', 'a', 'zzz'] },
        { id: 'b', agent: 'grok', domain: 'design', task: 'макеты' },
        { id: 'c', agent: 'claude', task: '' },
      ],
    }),
    '```',
  ].join('\n');
  const tasks = parsePlan(text, (domain, wanted) => (wanted === 'codex' || wanted === 'claude' ? wanted : domain === 'design' ? 'gemini' : undefined))!;
  assert.deepEqual(
    tasks.map((t) => [t.id, t.agent, t.tier, t.dependsOn]),
    [
      ['a', 'codex', 'hard', ['b']],
      ['b', 'gemini', 'standard', []],
    ],
  );
  assert.equal(tasks[1].title, 'Task 2');
  assert.equal(stripPlanBlock(text), 'Подход: бэкенд — Codex.');
  assert.equal(stripPlanBlock('План:\n```team-plan\n{"tasks": ['), 'План:');
  assert.equal(parsePlan('```team-plan\n{oops\n```', () => 'claude'), undefined);
  assert.equal(parsePlan('без плана', () => 'claude'), undefined);

  const report = 'Итог.\n```team-plan\n{"tasks": []}\n```\n```team-status\n{"status": "blocked", "reason": "нужен доступ к GitLab"}\n```';
  assert.deepEqual(parseStatus(report), { status: 'blocked', reason: 'нужен доступ к GitLab' });
  assert.equal(stripPlanBlock(report), 'Итог.');
  assert.deepEqual(parsePlan(report, () => 'claude'), []);
  assert.equal(parseStatus('```team-status\n{"status": "maybe"}\n```'), undefined);
});

test('profile shifts the tier within bounds', () => {
  assert.equal(shiftTier('standard', 'eco'), 'trivial');
  assert.equal(shiftTier('trivial', 'eco'), 'trivial');
  assert.equal(shiftTier('hard', 'max'), 'critical');
  assert.equal(shiftTier('critical', 'max'), 'critical');
});

test('router: affinity first, spent quota shifts work to colleagues', () => {
  assert.equal(router.pickAgent({ domain: 'code' }, ctx()), 'codex');
  assert.equal(router.pickAgent({ domain: 'writing' }, ctx()), 'claude');
  const all = (limits = {}) => ({ ...ctx(limits), available: ['claude', 'codex', 'gemini'] as AgentId[] });
  assert.equal(router.pickAgent({ domain: 'frontend' }, all()), 'claude');
  const busyWeek = { claude: { weekly: { usedPercent: 65, resetsAt: now() + 86400 }, updatedAt: 0 } };
  assert.equal(router.pickAgent({ domain: 'frontend' }, all(busyWeek)), 'gemini');
  const exhausted = { codex: { fiveHour: { usedPercent: 99, resetsAt: now() + 3600 }, updatedAt: 0 } };
  assert.equal(router.pickAgent({ domain: 'code' }, ctx(exhausted)), 'claude');
  const reset = { codex: { fiveHour: { usedPercent: 99, resetsAt: now() - 10 }, updatedAt: 0 } };
  assert.equal(router.pickAgent({ domain: 'code' }, ctx(reset)), 'codex');
  assert.equal(router.pickAgent({ domain: 'code' }, ctx(), ['codex']), 'claude');
});

test('router: tier maps to model and effort', () => {
  assert.deepEqual(router.modelFor('claude', 'trivial'), { model: 'haiku', effort: 'low' });
  assert.deepEqual(router.modelFor('codex', 'critical'), { model: 'gpt-6-astra', effort: 'high' });
  assert.deepEqual(router.modelFor('gemini', 'standard'), { model: 'gemini-4-argon-low', effort: 'low' });
});

test('router: a mention keeps the tier of the agent\'s ongoing work', () => {
  const c: RouteContext = { ...ctx(), profile: 'balanced', autonomy: 'auto', recent: '', cwd: '' };
  const followUp = 'ты можешь продолжать свою часть работы или нет?';
  assert.equal(router.forAgent('gemini', followUp, c).model, 'gemini-3.8-flash-low');
  assert.equal(router.forAgent('gemini', followUp, c, undefined, 'hard').model, 'gemini-4-argon-medium');
  assert.equal(router.forAgent('gemini', 'спасибо!', c, undefined, 'hard').tier, 'trivial');
  assert.equal(router.forAgent('gemini', `вопрос критический, ${followUp}`, c, undefined, 'standard').model, 'gemini-4-argon-high');
  assert.equal(router.forAgent('gemini', followUp, { ...c, profile: 'max' }).tier, 'standard');
});

test('discussions and reviews run on strong models', () => {
  assert.equal(discussionTier('как назвать проект?', 'balanced'), 'hard');
  assert.equal(router.modelFor('gemini', discussionTier('как назвать проект?', 'balanced')).model, 'gemini-4-argon-medium');
  assert.equal(discussionTier('критический выбор архитектуры', 'balanced'), 'critical');
  assert.equal(discussionTier('как назвать проект?', 'max'), 'critical');
  assert.equal(discussionTier('как назвать проект?', 'eco'), 'standard');
});

test('limits parsing', () => {
  const c = parseClaudeLimits({ unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: 1 }, seven_day: { utilization: 0.1, resetsAt: 2 } } });
  assert.equal(Math.round(c!.fiveHour!.usedPercent), 42);
  assert.equal(Math.round(c!.weekly!.usedPercent), 10);
  const x = parseCodexRateLimits({ primary: { used_percent: 12, window_minutes: 300, resets_at: 5 }, secondary: { used_percent: 3, window_minutes: 10080, resets_at: 6 } });
  assert.deepEqual([x!.fiveHour!.usedPercent, x!.weekly!.usedPercent], [12, 3]);
  // Codex on Pro (app-server answers in camelCase): one weekly window, no 5-hour one.
  const pro = parseCodexRateLimits({ primary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: 7 }, secondary: null });
  assert.equal(pro!.fiveHour, null);
  assert.deepEqual(pro!.weekly, { usedPercent: 30, resetsAt: 7 });
  assert.equal(effectiveUsage(pro, 0), 30);
});

test('quota: read through each CLI without a model call', async () => {
  const claude = await new ClaudeAdapter(() => fakeReplyCli('claude-usage.json')).readLimits();
  assert.deepEqual([claude?.fiveHour?.usedPercent, claude?.weekly?.usedPercent], [44, 7]);
  const codex = await new CodexAdapter(() => fakeReplyCli('codex-app-server.jsonl')).readLimits();
  assert.equal(codex?.fiveHour, null, 'no 5-hour window on this plan');
  assert.deepEqual(codex?.weekly, { usedPercent: 2, resetsAt: 1792951824 });
  const gemini = await new GeminiAdapter(() => fakeReplyCli('agy-usage.json')).readLimits();
  assert.deepEqual([Math.round(gemini!.fiveHour!.usedPercent), Math.round(gemini!.weekly!.usedPercent)], [19, 6], 'the Gemini group, not Claude/GPT');
  assert.equal(gemini!.weekly!.resetsAt, Date.parse('2026-10-25T18:05:38Z') / 1000);
});

test('quota: reset times in Claude /usage', () => {
  const at = (...d: [number, number, number, number, number]) => new Date(...d).getTime() / 1000;
  const l = parseClaudeUsage('Current session: 41% used · resets Oct 18, 10:50pm (UTC)\nCurrent week (all models): 7% used · resets Oct 22, 1pm (UTC)', new Date(2026, 9, 18, 20, 0));
  assert.deepEqual(l!.fiveHour, { usedPercent: 41, resetsAt: at(2026, 9, 18, 22, 50) });
  assert.deepEqual(l!.weekly, { usedPercent: 7, resetsAt: at(2026, 9, 22, 13, 0) });
  const newYear = parseClaudeUsage('Current week (all models): 3% used · resets Jan 2, 12am (UTC)', new Date(2026, 11, 30, 12, 0));
  assert.equal(newYear!.weekly!.resetsAt, at(2027, 0, 2, 0, 0));
  assert.equal(newYear!.fiveHour, undefined, 'a window missing from the text stays unknown');
  assert.equal(parseClaudeUsage('You are using an API key'), undefined);
});

test('claude adapter: replays a recorded stream', async () => {
  const events: AgentEvent[] = [];
  const out = await new ClaudeAdapter(() => fakeCli('claude-stream.jsonl')).run(
    { prompt: 'x', cwd: '/data/harness', autonomy: 'readonly' },
    (e) => events.push(e),
    new AbortController().signal,
  );
  assert.ok(out.ok, out.error);
  assert.equal(out.text, '0.1.0');
  assert.ok(out.sessionId);
  const streamed = events.filter((e) => e.kind === 'text').map((e) => (e as { delta: string }).delta).join('');
  assert.equal(streamed, '0.1.0', 'text arrives once, via deltas');
  assert.ok(events.some((e) => e.kind === 'tool' && e.name === 'Read' && e.detail === 'package.json'));
  assert.ok(events.some((e) => e.kind === 'tool_done' && e.ok));
  assert.ok(events.some((e) => e.kind === 'limits'));
});

test('codex adapter: replays a recorded stream', async () => {
  const events: AgentEvent[] = [];
  const out = await new CodexAdapter(() => fakeCli('codex-stream.jsonl')).run(
    { prompt: 'x', cwd: '/data/harness', autonomy: 'readonly', ephemeral: true },
    (e) => events.push(e),
    new AbortController().signal,
  );
  assert.ok(out.ok, out.error);
  assert.equal(out.text, 'icon.svg');
  assert.ok(events.some((e) => e.kind === 'tool' && e.name === 'Shell'));
  assert.ok(events.some((e) => e.kind === 'tool_done' && e.ok));
  assert.ok(out.usage && out.usage.input > 0);
});

test('gemini (agy) adapter: replays a recorded stream', async () => {
  const events: AgentEvent[] = [];
  const out = await new GeminiAdapter(() => fakeCli('gemini-stream.jsonl')).run(
    { prompt: 'x', cwd: '/data/harness', autonomy: 'auto', model: 'gemini-3.8-flash-low' },
    (e) => events.push(e),
    new AbortController().signal,
  );
  assert.ok(out.ok, out.error);
  assert.equal(out.text, 'icon.svg');
  assert.ok(out.sessionId);
  assert.ok(events.some((e) => e.kind === 'tool' && e.name === 'run_command' && e.detail === 'ls media'));
  assert.ok(events.some((e) => e.kind === 'tool_done' && e.ok));
  assert.ok(events.some((e) => e.kind === 'model'));
});

test('quota errors: each CLI\'s wording, and when the quota comes back', () => {
  const now = new Date(2026, 9, 25, 12, 0).getTime();
  const nowS = now / 1000;
  const agy = quotaError('Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 163h58m6s.', now);
  assert.deepEqual(agy, { until: nowS + 163 * 3600 + 58 * 60 + 6, known: true });
  const codex = quotaError("You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again in 2 days 3 hours 4 minutes.", now);
  assert.equal(codex?.until, nowS + 2 * 86400 + 3 * 3600 + 4 * 60);
  const codexAt = quotaError("You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Oct 27th, 2026 3:04 PM.", now);
  assert.equal(codexAt?.until, new Date(2026, 9, 27, 15, 4).getTime() / 1000);
  const codexToday = quotaError("You've hit your usage limit. Try again at 9:30 AM.", now);
  assert.equal(codexToday?.until, new Date(2026, 9, 26, 9, 30).getTime() / 1000, 'a time already past today is tomorrow');
  const claude = quotaError('5-hour limit reached ∙ resets 3pm (Europe/Moscow)', now);
  assert.equal(claude?.until, new Date(2026, 9, 25, 15, 0).getTime() / 1000);
  const claudeWeek = quotaError("You've hit your limit · resets Oct 30, 9am", now);
  assert.equal(claudeWeek?.until, new Date(2026, 9, 30, 9, 0).getTime() / 1000);
  assert.equal(quotaError('Claude AI usage limit reached|1793000000', now)?.until, 1793000000);
  assert.deepEqual(quotaError('RESOURCE_EXHAUSTED: quota exceeded', now), { until: nowS + 3600, known: false });
  assert.deepEqual(quotaError('429 Too Many Requests', now), { until: nowS + 300, known: false });
  assert.equal(quotaError('session not found', now), undefined);
  assert.equal(quotaError('Нет разрешения на: run_command — попробуйте режим «Правки»', now), undefined);
  assert.equal(quotaError(undefined, now), undefined);
});

test('quota: an agent whose run hit the quota sits out until the reset, whatever its windows say', () => {
  const l: AgentLimits = { weekly: { usedPercent: 1, resetsAt: now() + 86400 }, exhausted: { until: now() + 3600, message: 'quota' }, updatedAt: 0 };
  assert.equal(exhaustedUntil(l), now() + 3600);
  assert.equal(effectiveUsage(l), 100);
  assert.ok(quotaPenalty(l) >= 100);
  assert.equal(router.pickAgent({ domain: 'code' }, ctx({ codex: l })), 'claude');
  const lifted = { ...l, exhausted: { until: now() - 1, message: 'quota' } };
  assert.equal(exhaustedUntil(lifted), undefined);
  assert.equal(effectiveUsage(lifted), 1);
});

test('models: pins override the tier table; the lead sees models per tier; plans may name a model', () => {
  const c: RouteContext = { ...ctx(), profile: 'balanced', autonomy: 'auto', recent: '', cwd: '', models: { gemini: 'gemini-3.8-flash-high' } };
  const pinned = router.forAgent('gemini', 'критическая задача', c);
  assert.equal(pinned.model, 'gemini-3.8-flash-high');
  assert.equal(pinned.tier, 'critical');
  assert.equal(router.forAgent('claude', 'критическая задача', c).model, 'opus');
  const roster = router.roster({ available: ['claude', 'gemini'], limits: {}, models: c.models });
  assert.match(roster, /Claude.*trivial → haiku, standard → sonnet, hard → opus, critical → opus/);
  assert.match(roster, /Gemini.*gemini-3\.8-flash-high for every tier \(pinned by the CEO\)/);
  const plan = '```team-plan\n{"tasks": [{"id": "a", "agent": "gemini", "task": "x", "model": "gemini-3.8-flash-high"}, {"id": "b", "agent": "gemini", "task": "y", "model": "--yolo"}]}\n```';
  assert.deepEqual(parsePlan(plan, (_, w) => w as AgentId)!.map((t) => t.model), ['gemini-3.8-flash-high', undefined]);
});

test('models: lists to pin from each CLI', () => {
  assert.deepEqual(parseAgyModels('Fetching available models...\ngemini-4-argon-high\tGemini 4 Argon (High)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\ngemini-3.8-flash-low\tGemini 3.8 Flash (Low)\n'), [
    'gemini-4-argon-high',
    'gemini-3.8-flash-low',
  ]);
  assert.deepEqual(
    parseCodexModels({ models: [{ slug: 'gpt-6-luna', priority: 5, visibility: 'list' }, { slug: 'gpt-reserve', priority: 4, visibility: 'hide' }, { slug: 'gpt-6.1-sol', priority: 1, visibility: 'list' }] }),
    ['gpt-6.1-sol', 'gpt-6-luna'],
  );
  assert.deepEqual(parseCodexModels(undefined), []);
});

test('gemini (agy) adapter: a resumed conversation reports this run\'s tokens, not the whole conversation\'s', async () => {
  const run = (sessionId?: string) =>
    new GeminiAdapter(() => fakeCli('gemini-resumed.jsonl')).run({ prompt: 'x', cwd: '/data/harness', autonomy: 'readonly', sessionId }, () => {}, new AbortController().signal);
  const resumed = await run('f11ee94a-190a-45c1-9436-ca8bca53ae17');
  assert.ok(resumed.ok, resumed.error);
  assert.deepEqual(resumed.usage, { input: 8672, output: 2, cached: 0 }, 'the result says 16342: both runs of the conversation');

  const failed = await new GeminiAdapter(() => fakeCli('gemini-quota.jsonl')).run(
    { prompt: 'x', cwd: '/data/harness', autonomy: 'auto', sessionId: 'old' },
    () => {},
    new AbortController().signal,
  );
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? '', /^Individual quota reached/);
  assert.deepEqual(failed.usage, { input: 120000, output: 1200, cached: 0 });
});

test('gemini (agy) adapter: a malformed function call resumes the conversation instead of failing the run', async () => {
  const runs: string[] = [];
  const log = { info: (m: string) => m.startsWith('$ ') && runs.push(m), error: () => {} };
  const run = (bin: string) => new GeminiAdapter(() => bin, log).run({ prompt: 'x', cwd: '/data/harness', autonomy: 'readonly' }, () => {}, new AbortController().signal);

  const out = await run(fakeCliSeq(['gemini-malformed.jsonl', 'gemini-resumed.jsonl']));
  assert.ok(out.ok, out.error);
  assert.equal(out.text, 'OK2');
  assert.deepEqual(out.usage, { input: 30126 + 8672, output: 331 + 2, cached: 0 }, 'both attempts are one reply');
  assert.equal(runs.length, 2);
  assert.match(runs[1], /--conversation f11ee94a-190a-45c1-9436-ca8bca53ae17/);
  assert.match(runs[1], /--mode plan/, 'the retry keeps the read-only flags');

  runs.length = 0;
  const stuck = await run(fakeCliSeq(['gemini-malformed.jsonl']));
  assert.equal(stuck.ok, false);
  assert.match(stuck.error ?? '', /Malformed function call/);
  assert.doesNotMatch(stuck.error ?? '', /AGY_ERROR/);
  assert.equal(runs.length, 3, 'two retries, then the error goes to the chat');
});

test('gemini (agy) adapter: an old error that agy repeats in the result does not fail a run that answered', async () => {
  // Recorded live with agy 1.4.12: the conversation hit "stream idle timeout" 11 days earlier; this run answered
  // "OK" and exited 0, yet the result says status ERROR, that old error and finished_reason "error".
  const runs: string[] = [];
  const log = { info: (m: string) => m.startsWith('$ ') && runs.push(m), error: () => {} };
  const out = await new GeminiAdapter(() => fakeCliSeq(['gemini-stale-error.jsonl']), log).run(
    { prompt: 'x', cwd: '/data/harness', autonomy: 'auto', sessionId: '9e2bf144-848b-4fe4-87a5-2666bb4704af' },
    () => {},
    new AbortController().signal,
  );
  assert.ok(out.ok, out.error);
  assert.equal(out.text, 'OK');
  assert.equal(runs.length, 1, 'no resume: the run is fine');
  assert.deepEqual(out.usage, { input: 88085, output: 1, cached: 0 });
});

test('gemini (agy) adapter: a run that ends without an answer on an old error is resumed and not blamed on it', async () => {
  // 2026-10-29: the run stopped after a read_file call (exit 3), and AGY_ERROR named step 1964 from ten days before.
  const runs: string[] = [];
  const log = { info: (m: string) => m.startsWith('$ ') && runs.push(m), error: () => {} };
  const run = (bin: string) =>
    new GeminiAdapter(() => bin, log).run({ prompt: 'x', cwd: '/data/harness', autonomy: 'auto', sessionId: '99572dd6-0dc7-4015-9d24-268783d4cebd' }, () => {}, new AbortController().signal);

  const out = await run(fakeCliSeq(['gemini-ended-stale.jsonl', 'gemini-resumed.jsonl']));
  assert.ok(out.ok, out.error);
  assert.equal(out.text, 'OK2');
  assert.equal(runs.length, 2);

  runs.length = 0;
  const stuck = await run(fakeCliSeq(['gemini-ended-stale.jsonl']));
  assert.equal(stuck.ok, false);
  assert.equal(stuck.error, t().cli.noAnswer('agy'), 'not the old "Malformed function call"');
  assert.equal(runs.length, 3);
  assert.equal(agyError('noise\nAGY_ERROR: {"short_error":"x","error_id":"u-7"}\n')?.error_id, 'u-7');
  assert.equal(agyError('error: x\n'), undefined);
});

test('gemini (agy) adapter: read-only runs may read the files outside the workspace that the prompt names', async () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-dirs-'));
  const [ws, out, docs] = ['ws', 'Downloads', 'docs'].map((d) => join(root, d));
  for (const d of [join(ws, 'src'), out, join(docs, 'sub')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(out, 'прототип.html'), '');
  const prompt = `Изучи ${out}/прототип.html, ${docs}/sub и папку file://${docs}. и ${ws}/src; ~300 строк, src/a.ts, https://example.com/x, ${root}/missing.md`;
  assert.deepEqual(outsideDirs(prompt, ws), [out, docs]);
  assert.deepEqual(outsideDirs(`${homedir()}/ и ~/. и /. и ${dirname(homedir())} и /etc/ и /proc/self`, ws), [], 'home, its parents, top-level and system folders are too broad');

  const runs: string[] = [];
  const log = { info: (m: string) => m.startsWith('$ ') && runs.push(m), error: () => {} };
  const gemini = new GeminiAdapter(() => fakeCli('gemini-stream.jsonl'), log);
  const run = (p: string, autonomy: Autonomy, sessionId?: string) => gemini.run({ prompt: p, cwd: ws, autonomy, sessionId }, () => {}, new AbortController().signal);
  const first = await run(prompt, 'readonly');
  assert.match(runs[0], new RegExp(`--add-dir ${out} --add-dir ${docs}`));
  await run('а теперь сравни со скриншотами', 'readonly', first.sessionId);
  assert.match(runs[1], new RegExp(`--add-dir ${out}`), 'the conversation remembers the folders');
  await run(prompt, 'auto');
  assert.doesNotMatch(runs[2], /--add-dir/, 'the sandbox stays as it is');
});

test('native commands: what counts as a command, and what each CLI lists (P01S16C01)', () => {
  assert.deepEqual(parseNativeCommand('@claude /compact'), { mention: 'claude', name: 'compact', args: '' });
  assert.deepEqual(parseNativeCommand('  @Codex /agents-echo say hi\nplease '), { mention: 'Codex', name: 'agents-echo', args: 'say hi\nplease' });
  assert.deepEqual(parseNativeCommand('@claude /plugin:skill-name'), { mention: 'claude', name: 'plugin:skill-name', args: '' });
  assert.deepEqual(parseNativeCommand('@claude /__remote-workflow'), { mention: 'claude', name: '__remote-workflow', args: '' });
  // A bare slash waits in the menu; a command without a member still counts, so the composer can ask for one.
  assert.deepEqual(parseNativeCommand('@claude /'), { mention: 'claude', name: '', args: '' });
  assert.deepEqual(parseNativeCommand('/compact keep the to-dos'), { mention: undefined, name: 'compact', args: 'keep the to-dos' });
  // Paths and slashes elsewhere stay text.
  for (const text of ['@claude /src/app.ts is broken', '/src/app.ts', '@claude look at /etc', 'see @claude /compact', '@claude //x']) {
    assert.equal(parseNativeCommand(text), undefined, text);
  }

  const init = {
    type: 'control_response',
    response: {
      subtype: 'success',
      response: {
        commands: [
          { name: 'compact', description: 'Free up context', argumentHint: '<optional custom summarization instructions>', builtin: true },
          { name: 'context', description: 'Show current context usage', argumentHint: '', builtin: true },
          { name: 'usage', description: 'Show session cost', argumentHint: '', aliases: ['cost', 'stats'], builtin: true },
          { name: 'clear', description: 'Start a new session', argumentHint: '[name]', aliases: ['reset', 'new'], builtin: true },
          { name: 'model', description: 'Set the AI model', argumentHint: '<model>', builtin: true },
          { name: 'greet', description: 'Greets someone by name (project)', argumentHint: '<name>', descriptionEnding: ' (project)' },
          { name: 'superpowers:brainstorming', description: 'Explore intent' },
        ],
      },
    },
  };
  const kinds = Object.fromEntries(parseClaudeCommands(init)!.map((c) => [c.name, c.kind]));
  assert.deepEqual(kinds, {
    compact: 'compact', context: 'query', usage: 'query', cost: 'query', stats: 'query',
    clear: 'reset', reset: 'reset', new: 'reset', model: 'builtin', greet: 'prompt', 'superpowers:brainstorming': 'prompt',
  });
  assert.equal(parseClaudeCommands(init)!.find((c) => c.name === 'greet')!.argumentHint, '<name>');
  assert.equal(parseClaudeCommands(init)!.find((c) => c.name === 'context')!.argumentHint, undefined);
  assert.equal(parseClaudeCommands({ type: 'system', subtype: 'init' }), undefined);

  // Claude's /compact: the outcome and the context sizes it reports.
  const seen: Parameters<typeof readCompaction>[1] = {};
  for (const line of [
    { type: 'system', subtype: 'status', status: 'compacting' },
    { type: 'system', subtype: 'status', status: null, compact_result: 'success' },
    { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 61629, post_tokens: 27283 } },
    { type: 'result', subtype: 'success', is_error: false, num_turns: 0 },
  ]) readCompaction(line, seen);
  assert.deepEqual({ result: seen.result, before: seen.before, after: seen.after }, { result: 'success', before: 61629, after: 27283 });

  // Codex: enabled skills once each, and compaction done only when its item and turn complete for this thread.
  const skills = parseCodexSkills({
    data: [
      { cwd: '/p', errors: [], skills: [{ name: 'agents-echo', description: 'Echo', enabled: true }, { name: 'off', description: 'x', enabled: false }] },
      { cwd: '/q', errors: [], skills: [{ name: 'agents-echo', description: 'Echo', enabled: true }, { name: 'imagegen', description: 'long', shortDescription: 'Images', enabled: true }] },
    ],
  });
  assert.deepEqual(skills.map((s) => [s.name, s.kind, s.description]), [['agents-echo', 'prompt', 'Echo'], ['imagegen', 'prompt', 'Images']]);
  const compaction = (lines: any[]) => {
    const state = {};
    for (const m of lines) {
      const out = readCodexCompaction(m, 't-a', state);
      if (out) return out;
    }
    return undefined;
  };
  const item = (thread: string) => ({ method: 'item/completed', params: { threadId: thread, item: { type: 'contextCompaction' } } });
  const turn = (thread: string, status: string, error?: string) => ({ method: 'turn/completed', params: { threadId: thread, turn: { status, error: error ? { message: error } : null } } });
  assert.deepEqual(compaction([{ id: 3, result: {} }, item('t-a'), turn('t-a', 'completed')]), { ok: true });
  assert.equal(compaction([{ id: 3, result: {} }, item('t-b'), turn('t-b', 'completed')]), undefined, "another thread's events don't count");
  assert.deepEqual(compaction([{ id: 3, result: {} }, turn('t-a', 'completed')]), { ok: false, error: 'completed' }, 'a turn without the compaction item failed');
  assert.deepEqual(compaction([turn('t-a', 'failed', 'context too small')]), { ok: false, error: 'context too small' });
  assert.deepEqual(compaction([{ id: 2, error: { message: 'thread not found' } }]), { ok: false, error: 'thread not found' });
});

test('native commands: run in the chat they were typed in, keep its session, and wait while a message is routed (P01S16C01)', async () => {
  const runs: string[] = [];
  const compacts: string[] = [];
  const fake = (id: AgentId): AgentAdapter => ({
    id,
    detect: async () => ({ id, installed: true }),
    run: async (req) => {
      runs.push(`${id} ${req.sessionId ?? 'new'} ${req.native ? '/' + req.native.name : 'prompt'}`);
      if (req.native && req.sessionId === 'lost') return { ok: false, text: '', error: 'No conversation found with session ID: lost' };
      return { ok: true, text: 'ok', sessionId: req.sessionId ?? `${id}-new` };
    },
    listCommands: async () => [],
    compact: async (req) => {
      compacts.push(req.sessionId);
      return { ok: true };
    },
  });
  // Routing that waits until the test lets it pick Claude.
  const slow = new Router(() => config, {} as never, () => tmpdir());
  let routed!: () => void;
  slow.route = async (text, rctx) => {
    await new Promise<void>((r) => (routed = r));
    return { route: slow.forAgent('claude', text, rctx), team: false };
  };
  const orch = new Orchestrator({
    adapters: { claude: fake('claude'), codex: fake('codex'), gemini: fake('gemini') },
    router: slow,
    log: nullLogger,
    cwd: () => tmpdir(),
    available: () => ['claude', 'codex'],
    limits: () => ({}),
    onLimits: () => {},
    onExhausted: () => {},
    onRunEnd: () => {},
    onChange: () => {},
    onSettled: () => {},
    maxIterations: () => 5,
    hasQueued: () => false,
    maxHandoffs: () => 0,
  });
  const prefs: Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'auto', autopilot: false };
  const chat = (claude: string) => ({ ...newConversation(), sessions: { claude: { id: claude, seen: -1 } as AgentSession } });
  const compact = { command: { name: 'compact', description: '', kind: 'compact' } as NativeCommand };
  const greet = { command: { name: 'greet', description: '', kind: 'prompt' } as NativeCommand };
  const reply = () => orch.conversation.messages.filter((m) => m.command).at(-1)!;

  // A message still being routed may go to Claude: compacting its session waits.
  orch.load(chat('a'));
  const routing = orch.send('fix the parser', prefs);
  await orch.nativeCommand('@claude /compact', 'claude', 'compact', '', async () => compact, prefs);
  assert.deepEqual(compacts, []);
  assert.equal(reply().error, t().commands.routing);
  routed();
  await routing;
  assert.deepEqual(runs, ['claude a prompt']);
  await orch.nativeCommand('@claude /compact', 'claude', 'compact', '', async () => compact, prefs);
  assert.deepEqual(compacts, ['a'], 'once routed and answered, it compacts');

  // Another chat opened while the CLI lists its commands: the command runs in neither.
  const a = chat('a2');
  orch.load(a);
  let answer!: (v: typeof compact) => void;
  const pending = orch.nativeCommand('@claude /compact', 'claude', 'compact', '', () => new Promise((r) => (answer = r)), prefs);
  orch.load(chat('b'));
  answer(compact);
  await pending;
  assert.deepEqual(compacts, ['a']);
  assert.equal(a.messages.at(-1)!.status, 'stopped');
  assert.equal(orch.conversation.messages.length, 0, 'nothing shows up in the chat opened meanwhile');
  await orch.nativeCommand('@claude /compact', 'claude', 'compact', '', async () => compact, prefs);
  assert.deepEqual(compacts, ['a', 'b'], 'typed in that chat, it runs there');

  // A command whose session can't be resumed fails once, with the reason; the chat keeps that session.
  orch.load(chat('lost'));
  await orch.nativeCommand('@claude /greet x', 'claude', 'greet', 'x', async () => greet, prefs);
  assert.deepEqual(runs.filter((r) => r.endsWith('/greet')), ['claude lost /greet']);
  assert.equal(orch.conversation.sessions.claude!.id, 'lost');
  assert.equal(reply().status, 'error');
  assert.match(reply().error!, /No conversation found/);
});
