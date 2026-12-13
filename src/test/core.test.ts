import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fakeCli, fakeCliSeq, fakeReplyCli } from './helpers';
import { ClaudeAdapter, parseClaudeLimits, parseClaudeUsage } from '../core/agents/claude';
import { CodexAdapter, parseCodexModels, parseCodexRateLimits } from '../core/agents/codex';
import { GeminiAdapter, acpConfig, agyError, outsideDirs, parseAgyModels } from '../core/agents/gemini';
import { insideWorkspace, realPath, refuseAll } from '../core/acp/permission';
import { runAcpTurn } from '../core/acp/run';
import { resolveLocale, setLocale, t } from '../i18n';
import { Orchestrator, discussionTier, handoffMentions, parseMentions, teamBrief } from '../core/orchestrator';
import { resolveBinary } from '../core/proc';
import { prompts } from '../core/prompts';
import { parsePlan, parseStatus, stripPlanBlock } from '../core/plan';
import { exhaustedUntil, quotaError } from '../core/quota';
import { Router, effectiveUsage, heuristicAssessment, isSmallTalk, quotaPenalty, shiftTier, type RouteContext, type RouterConfig } from '../core/router';
import type { AgentEvent, AgentId, AgentLimits, Autonomy } from '../core/types';
import { ClaudeQuestions } from '../core/agents/claudeQuestions';
import { acceptsQuestions, interruptQuestions, Questions } from '../core/questions';
import { waitingForUser, type ChatMessage, type QuestionReply } from '../core/types';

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

test('P01S15: scope equal CLI ids to a run, validate all fields, acknowledge exactly once', () => {
  const open = () => {
    const owner: ChatMessage = { id: 'm', role: 'agent', status: 'streaming', createdAt: 1, parts: [] };
    const registry = new Questions(() => {});
    const lines: any[] = [];
    const stop = new AbortController();
    const cli = new ClaudeQuestions(registry.forRun(owner, stop.signal));
    cli.open({ write: (line) => !!lines.push(JSON.parse(line).response) });
    const ask = (id: string, name = 'AskUserQuestion') => cli.handle({
      type: 'control_request', request_id: id, request: {
        subtype: 'can_use_tool', tool_name: name, tool_use_id: 'tool-' + id,
        input: { questions: [
          { question: 'Which?', options: [{ label: 'Unit', description: 'Fast' }, { label: 'Full' }], multiSelect: false },
          { question: 'Suites?', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true },
        ] },
      },
    });
    const ack = (id: string, denial?: string) => cli.handle({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'tool-' + id, is_error: !!denial, content: denial },
    ] } });
    const waiting = () => waitingForUser({ messages: [owner, { ...owner, id: 'other', questions: undefined }] });
    ask('1');
    return { registry, owner, cli, lines, stop, ask, ack, waiting, card: owner.questions![0] };
  };
  const a = open(), b = open();
  assert.equal(a.waiting(), true);
  assert.notEqual(a.card.id, b.card.id);
  assert.equal(a.card.questions[0].options[0].description, 'Fast');
  const other = open();
  assert.equal(other.card.questions[0].allowOther, true);
  other.registry.answer(other.card.id, { answers: { 0: { options: [], text: 'GREEN-77' }, 1: { options: ['1'] } } });
  assert.equal(other.lines[0].response.updatedInput.answers['Which?'], 'GREEN-77');
  other.ack('1');
  assert.equal(other.card.status, 'answered');
  const valid = { answers: { 0: { options: ['0'] }, 1: { options: ['0', '1'], text: 'C' } } };
  b.registry.answer(a.card.id, valid);
  assert.equal(b.lines.length, 0);
  a.ask('1');
  a.ask('2');
  a.ask('write', 'Write');
  assert.equal(a.owner.questions!.length, 2);
  assert.equal(a.lines.shift().response.behavior, 'deny');
  for (const bad of [{ options: ['0', '1'] }, { options: ['0'], text: 'Full' }, { options: ['x'] }, { options: [] }]) {
    a.registry.answer(a.card.id, { answers: { ...valid.answers, 0: bad } });
    assert.equal(a.card.invalid, '0');
  }
  a.registry.answer(a.card.id, { answers: { ...valid.answers, 1: { options: ['0', '0'] } } });
  assert.equal(a.card.invalid, '1');
  a.registry.answer(a.card.id, { answers: { ...valid.answers, 2: { options: [] } } });
  assert.equal(a.lines.length, 0);
  a.registry.answer(a.card.id, valid);
  a.registry.answer(a.card.id, valid);
  a.registry.answer(a.card.id, { cancel: true });
  assert.equal(a.lines.length, 1);
  const r = a.lines[0];
  assert.equal(r.request_id, '1');
  assert.equal(r.response.toolUseID, 'tool-1');
  assert.deepEqual(r.response.updatedInput.answers, { 'Which?': 'Unit', 'Suites?': 'A, B, C' });
  assert.equal(a.card.status, 'sending');
  assert.equal(a.card.answers, undefined);
  a.ack('unrelated');
  assert.equal(a.card.status, 'sending');
  a.ack('1');
  assert.equal(a.card.status, 'answered');
  assert.equal(a.waiting(), true);
  const second = a.owner.questions![1];
  a.registry.answer(second.id, { cancel: true });
  a.registry.answer(second.id, valid);
  assert.equal(a.lines.length, 2);
  assert.equal(a.lines[1].response.behavior, 'deny');
  assert.equal(a.lines[1].response.updatedInput, undefined);
  a.ack('2', a.lines[1].response.message);
  assert.equal(second.status, 'cancelled');
  assert.equal(a.waiting(), false);
  assert.equal(b.waiting(), true);
  b.ask('other-use', 'Bash');
  const blocked = b.lines.shift().response;
  assert.equal(blocked.behavior, 'deny');
  assert.match(blocked.message, /permission.*Bash.*not been granted/i);
  b.stop.abort();
  assert.equal(b.waiting(), false);
  b.registry.answer(b.card.id, valid);
  assert.equal(b.lines.length, 0);
  assert.equal(b.card.status, 'interrupted');
  a.ask('3');
  a.registry.answer(a.owner.questions![2].id, valid);
  a.ask('4');
  const history: ChatMessage = JSON.parse(JSON.stringify(a.owner));
  a.cli.close();
  a.ack('3');
  assert.equal(a.owner.questions![2].status, 'interrupted');
  interruptQuestions(history);
  interruptQuestions(history);
  interruptQuestions({ ...history, questions: undefined });
  assert.deepEqual(history.questions!.map((q) => q.status), ['answered', 'cancelled', 'interrupted', 'interrupted']);
  assert.deepEqual(history.questions![0].answers, valid.answers);
});

test('P01S15: SDK text, exact server and ids, cancellation and failed transport', () => {
  const owner: ChatMessage = { id: 'm', role: 'agent', status: 'streaming', createdAt: 1, parts: [] };
  const registry = new Questions(() => {});
  const cli = new ClaudeQuestions(registry.forRun(owner, new AbortController().signal));
  const args: string[] = [];
  cli.configure(args, true);
  const server = Object.keys(JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers)[0];
  assert.ok(args.includes('mcp__' + server + '__ask_user'));
  assert.equal(args[args.indexOf('--disallowedTools') + 1], 'AskUserQuestion');
  const lines: any[] = [];
  cli.open({ write: (line) => !!lines.push(JSON.parse(line).response) });
  const ask = (id: string, name: string, fields = {}) => cli.handle({
    type: 'control_request', request_id: id, request: { subtype: 'mcp_message', server_name: name,
      message: { id: 7, method: 'tools/call', params: {
        name: 'ask_user', arguments: { questions: [{ question: 'Which?', ...fields }] }, _meta: { 'claudecode/toolUseId': 'u' + id },
      } },
    },
  });
  cli.handle({ type: 'assistant', message: { content: [{ type: 'text', text: 'Which?' }] } });
  ask('x', 'other');
  assert.equal(owner.questions, undefined);
  assert.equal(lines.pop().subtype, 'error');
  ask('a', server);
  const cards = (owner as ChatMessage).questions!;
  registry.answer(cards[0].id, { answers: { 0: { options: [], text: 'green' } } });
  const r = lines.pop();
  assert.equal(r.request_id, 'a');
  assert.equal(r.response.mcp_response.id, 7);
  assert.deepEqual(JSON.parse(r.response.mcp_response.result.content[0].text).answers, [{ question: 'Which?', values: ['green'] }]);
  cli.handle({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ua' }] } });
  assert.equal(cards[0].status, 'answered');
  ask('b', server);
  cli.handle({ type: 'control_cancel_request', request_id: 'b' });
  assert.equal(cards[1].status, 'interrupted');
  ask('expired', server);
  cli.handle({ type: 'result', subtype: 'success' });
  assert.equal(cards[2].status, 'interrupted');
  const options = [{ label: 'Unit' }, { label: 'Full' }];
  ask('free', server, { options });
  assert.equal(cards[3].questions[0].allowOther, true);
  registry.answer(cards[3].id, { answers: { 0: { options: [], text: 'other' } } });
  assert.equal(lines.pop().request_id, 'free');
  ask('limited', server, { options, allowOther: false });
  assert.equal(cards[4].questions[0].allowOther, false);
  registry.answer(cards[4].id, { answers: { 0: { options: [], text: 'other' } } });
  assert.equal(cards[4].invalid, '0');
  assert.equal(lines.length, 0);
  registry.answer(cards[4].id, { answers: { 0: { options: ['0'] } } });
  assert.equal(lines.pop().request_id, 'limited');
  ask('c', server);
  cli.open({ write: () => false });
  registry.answer(cards[5].id, { cancel: true });
  assert.equal(cards[5].status, 'interrupted');
});

test('P01S15: confidential input goes only to the original callback, never a view or stored answer', () => {
  const owner: ChatMessage = { id: 'm', role: 'agent', status: 'streaming', createdAt: 1, parts: [] };
  const snapshots: string[] = [];
  const registry = new Questions(() => snapshots.push(JSON.stringify(owner)));
  const sent: QuestionReply[] = [];
  const finish = registry.forRun(owner, new AbortController().signal)([
    { id: 'private', prompt: 'Value?', secret: true, options: [], multiple: false, allowOther: true },
  ], (r) => !!sent.push(r));
  const reply = { answers: { private: { options: [], text: 'S15-SENTINEL' } } };
  registry.answer(owner.questions![0].id, reply);
  finish(true);
  finish(false);
  assert.deepEqual(sent, [reply]);
  assert.equal(owner.questions![0].status, 'answered');
  assert.equal(snapshots.length, 3);
  assert.doesNotMatch(snapshots.join('') + JSON.stringify(owner), /S15-SENTINEL/);
});

test('P01S15: question eligibility follows purpose, independently of permissions', () => {
  for (const autonomy of ['readonly', 'auto', 'full']) {
    const ordinary = { autonomy, ephemeral: false };
    assert.equal(acceptsQuestions(ordinary), true);
    for (const flags of [{ side: true }, { ephemeral: true }, { noTools: true }, { jsonSchema: {} }, { native: {} }]) {
      assert.equal(acceptsQuestions({ ...ordinary, ...flags }), false, JSON.stringify(flags));
    }
  }
});

test('P01S15: isolated calls keep their tool restrictions and an unsupported CLI never retries automatically', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'harness-ask-legacy-'));
  const bin = join(cwd, 'cli');
  writeFileSync(bin, `#!/usr/bin/env node
const args = process.argv.slice(2);
const interactive = args.includes('--permission-prompt-tool');
require('node:fs').appendFileSync('calls', JSON.stringify({ interactive, mode: args[args.indexOf('--permission-mode')+1] }) + '\\n');
if (interactive) {
  console.error("error: unknown option '--permission-prompt-tool'");
  process.exit(1);
}
console.log(JSON.stringify({type:'result',subtype:'success',result:'Ready?'}));
`, { mode: 0o755 });
  if (process.platform === 'win32') writeFileSync(bin + '.cmd', '@node "%~dp0cli" %*\r\n');
  const adapter = new ClaudeAdapter(() => bin);
  const run = (flags: object) => adapter.run({
    cwd, autonomy: 'readonly', prompt: 'Test', askUser: () => assert.fail('unexpected card'), ...flags,
  }, () => {}, new AbortController().signal);
  for (const flags of [{ ephemeral: true }, { jsonSchema: {} }, { noTools: true }, { side: true }]) {
    assert.equal((await run(flags)).text, 'Ready?');
  }
  const unsupported = await run({});
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.error, t().question.unsupported);
  assert.equal((await run({})).text, 'Ready?');
  const calls = readFileSync(join(cwd, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(calls.map((c) => c.interactive), [false, false, false, false, true, false]);
  assert.equal(calls[4].mode, 'dontAsk');
  assert.equal(calls[5].mode, 'dontAsk');
});

// ---- P01S17C01: the ACP layer and Gemini over `agy acp` ----

/** A step of the stand-in ACP server's turn script. */
type AcpStep =
  | { update: object }
  | { ask: object }
  | { rpc: { id: number; method: string; params: object }; async?: boolean }
  | { awaitReply: number }
  | { disconnect: true }
  | { reply: object }
  /** Answers the oldest open prompt with a JSON-RPC error. */
  | { fail: object }
  | { waitPrompt: true }
  | { waitCancel: true }
  /** Starts a long-running child (a tool), records its pid, and ignores cancel and the end of stdin from then on. */
  | { hang: true };

/**
 * A stand-in for an ACP CLI: answers the handshake with `caps`, plays the next turn script on each `session/prompt`
 * (one process per turn, so the turn count lives in a file), and logs every message it receives. Started without
 * `acp`, it acts as print mode: logs its arguments and prints a minimal `-p` stream that answers "print ok".
 */
function fakeAcp(o: { caps?: object; turns: AcpStep[][]; load?: object[]; configError?: object }): { bin: string; log: () => any[]; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'harness-acp-'));
  const bin = join(dir, 'cli');
  const options = [
    { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }] },
    { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-argon' }] },
    { id: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
  ];
  const cfg = { dir, caps: o.caps ?? { loadSession: true, sessionCapabilities: { resume: {} } }, turns: o.turns, load: o.load ?? [], options, configError: o.configError };
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const o = ${JSON.stringify(cfg)};
const log = (x) => fs.appendFileSync(path.join(o.dir, 'log.jsonl'), JSON.stringify(x) + '\\n');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.0.0-fake'); process.exit(0); }
if (args[0] !== 'acp') {
  log({ print: args });
  if (args[1] === '/usage') process.exit(0);
  const i = args.indexOf('--conversation');
  const id = i >= 0 ? args[i + 1] : 'P-new';
  const ev = (event, body) => console.log(JSON.stringify({ event, conversation_id: id, [event]: body }));
  ev('init', { model: 'gemini-4-neon-low' });
  ev('step_update', { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'print ok', usage: { input_tokens: 7, output_tokens: 3 } });
  ev('result', { status: 'SUCCESS', response: 'print ok', usage: { input_tokens: 900, output_tokens: 90 } });
  process.exit(0);
}
log({ start: args, pid: process.pid });
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
let sid, seq = 0, cancelled = false, running = false, hung = false;
const prompts = [], answers = new Map(), waiters = [];
const next = () => new Promise((r) => waiters.push(r));
const wake = () => waiters.splice(0).forEach((f) => f());
async function play() {
  running = true;
  const file = path.join(o.dir, 'turn');
  const n = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
  fs.writeFileSync(file, String(n + 1));
  for (const s of o.turns[Math.min(n, o.turns.length - 1)]) {
    if (s.update) out({ method: 'session/update', params: { sessionId: sid, update: s.update } });
    else if (s.rpc) {
      out({ ...s.rpc, params: { sessionId: sid, ...s.rpc.params } });
      if (!s.async) while (!answers.has(s.rpc.id)) await next();
    } else if (s.awaitReply) { while (!answers.has(s.awaitReply)) await next(); }
    else if (s.disconnect) { process.stderr.write('stream was interrupted'); process.exit(1); }
    else if (s.ask) {
      const id = 'ask' + ++seq;
      out({ id, method: 'session/request_permission', params: { sessionId: sid, toolCall: s.ask, options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] } });
      while (!answers.has(id)) await next();
    } else if (s.waitPrompt) { while (prompts.length < 2) await next(); }
    else if (s.waitCancel) {
      while (!cancelled) await next();
      for (const p of prompts.splice(0)) out({ id: p, result: { stopReason: 'cancelled' } });
    } else if (s.hang) {
      hung = true;
      const tool = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
      fs.writeFileSync(path.join(o.dir, 'tool.pid'), String(tool.pid));
      setInterval(() => {}, 1000);
      await new Promise(() => {});
    } else if (s.reply) out({ id: prompts.shift(), result: s.reply });
    else if (s.fail) out({ id: prompts.shift(), error: s.fail });
  }
  running = false;
}
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('close', () => { if (!hung) process.exit(0); });
lines.on('line', (line) => {
  const m = JSON.parse(line);
  log(m);
  if (m.method === undefined) { answers.set(m.id, m.result); return wake(); }
  if (m.method === 'initialize') return out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: o.caps, agentInfo: { name: 'fake', version: '0' } } });
  if (m.method === 'session/new') { sid = 'S-new'; return out({ id: m.id, result: { sessionId: sid, configOptions: o.options } }); }
  if (m.method === 'session/resume') { sid = m.params.sessionId; return out({ id: m.id, result: { configOptions: o.options } }); }
  if (m.method === 'session/load') {
    sid = m.params.sessionId;
    for (const update of o.load) {
      if (update.rpc) out({ ...update.rpc, params: { sessionId: sid, ...update.rpc.params } });
      else out({ method: 'session/update', params: { sessionId: sid, update } });
    }
    return out({ id: m.id, result: { configOptions: o.options } });
  }
  if (m.method === 'session/set_config_option') {
    if (o.configError) return out({ id: m.id, error: o.configError });
    o.options.find((x) => x.id === m.params.configId).currentValue = m.params.value;
    return out({ id: m.id, result: { configOptions: o.options } });
  }
  if (m.method === 'session/prompt') { prompts.push(m.id); wake(); if (!running) play(); return; }
  if (m.method === 'session/cancel') { if (!hung) cancelled = true; return wake(); }
});
`,
  );
  chmodSync(bin, 0o755);
  if (process.platform === 'win32') writeFileSync(`${bin}.cmd`, '@node "%~dp0\\cli" %*\r\n');
  const log = () => (existsSync(join(dir, 'log.jsonl')) ? readFileSync(join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { bin, log, dir };
}

const chunk = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const said = (text: string) => ({ update: chunk(text) });
const usage = (input: number, output: number) => ({ inputTokens: input, outputTokens: output, thoughtTokens: 1, cachedReadTokens: 10, totalTokens: input + output + 11 });
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('acp: Gemini at full access runs over agy acp; read-only, edits, routing and one-shot calls stay in print mode', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const fake = fakeAcp({
    turns: [
      [
        said('Reading'),
        { update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', title: 'File a.txt', status: 'in_progress', locations: [{ path: join(ws, 'a.txt') }] } },
        { update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' } },
        { update: { sessionUpdate: 'usage_update', used: 2100, size: 1048576 } },
        { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hidden' } } },
        { update: { sessionUpdate: 'brand_new_update' } },
        said('Done.'),
        { reply: { stopReason: 'end_turn', usage: usage(100, 20) } },
      ],
    ],
  });
  const events: AgentEvent[] = [];
  const gemini = new GeminiAdapter(() => fake.bin);
  const run = (autonomy: Autonomy, extra: object = {}) => gemini.run({ prompt: 'x', cwd: ws, autonomy, model: 'gemini-4-argon-low', ...extra }, (e) => events.push(e), new AbortController().signal);

  const first = await run('full', { systemPrompt: 'BRIEF' });
  assert.ok(first.ok, first.error);
  assert.equal(first.text, 'Reading\n\nDone.', 'text after a tool starts a new block; thoughts are not shown');
  assert.equal(first.sessionId, 'S-new');
  assert.deepEqual(events[0], { kind: 'session', id: 'S-new' }, 'the session ID comes before anything else');
  assert.deepEqual(events.filter((e) => e.kind === 'model'), [{ kind: 'model', model: 'gemini-4-argon-low' }], 'the model the CLI reports after the config');
  assert.ok(events.some((e) => e.kind === 'tool' && e.name === 'read' && e.detail === 'a.txt'));
  assert.ok(events.some((e) => e.kind === 'tool_done' && e.ok));
  assert.deepEqual(first.usage, { input: 110, output: 21, cached: 10 }, "a new session's first turn: the reply's tokens");
  const log = fake.log();
  assert.deepEqual(log[0].start, ['acp', '--dangerously-skip-permissions']);
  assert.deepEqual(log.filter((m) => m.method === 'session/set_config_option').map((m) => [m.params.configId, m.params.value]), [['model', 'gemini-4-argon'], ['thought_level', 'low'], ['mode', 'default']]);
  assert.match(log.find((m) => m.method === 'session/prompt').params.prompt[0].text, /^BRIEF\n\n---\n\nx$/, 'a new session gets the brief');

  // The same tab: a resumed ACP turn, then print mode for read-only (a review), routing, structured output, and edits.
  const before = fake.log().length;
  const second = await run('full', { sessionId: 'S-new', systemPrompt: 'BRIEF' });
  const resumed = fake.log().slice(before);
  assert.equal(resumed.filter((m) => m.method === 'session/new').length, 0);
  assert.equal(resumed.find((m) => m.method === 'session/resume').params.sessionId, 'S-new');
  assert.equal(resumed.filter((m) => m.method === 'session/set_config_option').length, 3, 'the config is set again after a resume');
  assert.equal(second.usage, undefined, 'unverified per-turn usage: a resumed turn shows no token figures');
  await run('readonly', { sessionId: 'S-new' });
  await run('readonly', { ephemeral: true, jsonSchema: { type: 'object' } });
  await run('full', { ephemeral: true });
  await run('auto', { sessionId: 'S-new' });
  const prints = fake.log().filter((m) => m.print).map((m) => m.print.join(' '));
  assert.equal(prints.length, 4);
  assert.match(prints[0], /--settings|--mode plan/);
  assert.match(prints[0], /--conversation S-new/, 'a review in the tab continues the conversation ACP worked in');
  assert.doesNotMatch(prints[1], /--conversation/, 'a one-shot call carries no session');
  assert.match(prints[1], /--json-schema/);
  assert.doesNotMatch(prints[2], /--conversation/, 'a one-shot synthesis at full access stays in print mode too');
  assert.match(prints[3], /--dangerously-skip-permissions --sandbox/, 'editable stays in print mode: the D9 gate did not pass');
  assert.equal(fake.log().filter((m) => m.start).length, 2, 'only the two full-access turns started agy acp');
});

test('acp: resuming follows the CLI\'s capabilities; without any, the old session is kept and nothing is sent', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const turn = [said('fresh answer'), { reply: { stopReason: 'end_turn', usage: usage(5, 5) } }];
  // Only session/load: the replayed history is neither shown nor counted.
  const load = fakeAcp({ caps: { loadSession: true }, turns: [turn], load: [chunk('OLD HISTORY'), { sessionUpdate: 'usage_update', used: 999999, size: 1 }] });
  const events: AgentEvent[] = [];
  const out = await new GeminiAdapter(() => load.bin).run({ prompt: 'x', cwd: ws, autonomy: 'full', sessionId: 'S-old' }, (e) => events.push(e), new AbortController().signal);
  assert.ok(out.ok, out.error);
  assert.equal(out.text, 'fresh answer');
  assert.ok(!JSON.stringify(events).includes('OLD HISTORY'));
  assert.deepEqual(load.log().filter((m) => /^session\/(load|resume|new)$/.test(m.method)).map((m) => m.method), ['session/load']);

  // Neither: from the orchestrator down, the tab keeps its session and the CLI never gets session/new.
  const none = fakeAcp({ caps: {}, turns: [turn] });
  const reply = await askOld(none.bin, ws);
  assert.equal(reply.status, 'error');
  assert.equal(reply.error, t().cli.cannotResume('agy'));
  assert.equal(reply.sessions, 'S-old');
  assert.equal(none.log().filter((m) => m.method === 'session/new').length, 0);
  assert.equal(none.log().filter((m) => m.method === 'session/prompt').length, 0);

  // Resumed, then the model is refused: a model error, not a lost conversation.
  const model = fakeAcp({ turns: [turn], configError: { code: -32602, message: 'model not found: gemini-9' } });
  const refused = await askOld(model.bin, ws);
  assert.equal(refused.status, 'error');
  assert.match(refused.error ?? '', /model not found/);
  assert.equal(refused.sessions, 'S-old', 'the tab keeps its conversation');
  assert.equal(model.log().filter((m) => m.method === 'session/new').length, 0);
});

/** One message to Gemini at full access through the orchestrator, in a tab that already has session S-old. */
async function askOld(bin: string, ws: string, onChange?: (orch: Orchestrator) => void): Promise<{ status: string; error?: string; sessions?: string }> {
  const idle = { id: 'claude' as const, detect: async () => ({ id: 'claude' as const, installed: true }), run: async () => ({ ok: true, text: '' }) };
  const orch = new Orchestrator({
    adapters: { claude: idle, codex: { ...idle, id: 'codex' as const }, gemini: new GeminiAdapter(() => bin) },
    router,
    log: { info: () => {}, error: () => {} },
    cwd: () => ws,
    available: () => ['gemini'],
    limits: () => ({}),
    onLimits: () => {},
    onExhausted: () => {},
    onRunEnd: () => {},
    canAskUser: () => !!onChange,
    onChange: () => onChange?.(orch),
    onSettled: () => {},
    maxIterations: () => 1,
    hasQueued: () => false,
    maxHandoffs: () => 0,
  });
  orch.conversation.sessions.gemini = { id: 'S-old', seen: -1 };
  await orch.send('@gemini what did you change?', { mode: 'auto', profile: 'balanced', autonomy: 'full', autopilot: false });
  const reply = orch.conversation.messages.find((m) => m.role === 'agent')!;
  return { status: reply.status, error: reply.error, sessions: orch.conversation.sessions.gemini?.id };
}

test('acp: a turn ends with the reply to its last prompt, not the first one steering answers early (D6)', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const fake = fakeAcp({
    turns: [
      [
        { update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', title: 'npm test', status: 'in_progress' } },
        { waitPrompt: true },
        { reply: { stopReason: 'end_turn', usage: usage(100, 10) } },
        { update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' } },
        { update: { sessionUpdate: 'tool_call', toolCallId: 't2', kind: 'read', title: 'File late.txt', status: 'completed' } },
        said('Both done.'),
        { reply: { stopReason: 'end_turn', usage: usage(200, 20) } },
      ],
    ],
  });
  const events: AgentEvent[] = [];
  const out = await runAcpTurn(
    { cli: 'fake', binary: (await resolveBinary(fake.bin))!, args: ['acp'], cwd: ws, prompt: 'first', config: () => [], policy: refuseAll, turnUsage: true, log: { info: () => {}, error: () => {} }, onReady: (send) => assert.ok(send('second')) },
    (e) => events.push(e),
    new AbortController().signal,
  );
  assert.ok(out.ok, out.error);
  assert.equal(out.text, 'Both done.');
  assert.deepEqual(events.filter((e) => e.kind === 'tool_done').map((e) => e.kind === 'tool_done' && e.id), ['t1', 't2'], 'tools after the first reply belong to the turn');
  assert.deepEqual(out.usage, { input: 320, output: 32, cached: 20 }, 'per-turn usage adds up every reply of the turn');
});

test('acp: permissions — full access refuses any request and says which tool; editable allows only paths inside the workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-perm-'));
  const [ws, outside] = ['ws', 'outside'].map((d) => join(root, d));
  for (const d of [join(ws, 'src'), outside]) mkdirSync(d, { recursive: true });
  symlinkSync(outside, join(ws, 'link'), 'junction');
  writeFileSync(join(ws, 'src', 'a.ts'), '');
  const edit = (path: string) => ({ kind: 'edit', title: `Write ${path}`, locations: [{ path }] });

  // Path checks: "..", links, files that don't exist yet, tool input fields, no path at all.
  assert.deepEqual(insideWorkspace(edit(join(ws, 'src', '..', 'b.ts')), ws), { allow: true });
  assert.deepEqual(insideWorkspace(edit(join(ws, 'new', 'deep', 'c.ts')), ws), { allow: true }, 'a file in folders that do not exist yet');
  assert.deepEqual(insideWorkspace(edit('src/a.ts'), ws), { allow: true }, 'relative to the workspace');
  assert.equal(insideWorkspace(edit(join(ws, '..', 'outside', 'x.txt')), ws).allow, false);
  assert.equal(insideWorkspace(edit(join(ws, 'link', 'x.txt')), ws).allow, false, 'a link inside the workspace pointing out of it');
  assert.equal(insideWorkspace({ kind: 'edit', title: 'w', rawInput: { file_path: join(outside, 'y.txt') } }, ws).allow, false);
  assert.equal(insideWorkspace({ kind: 'delete', title: 'Remove', rawInput: { paths: [join(ws, 'src', 'a.ts'), join(outside, 'z')] } }, ws).allow, false, 'every target must be inside');
  assert.match(String((insideWorkspace({ kind: 'edit', title: 'Mystery edit' }, ws) as { what: string }).what), /Mystery edit/);
  assert.deepEqual(insideWorkspace({ kind: 'execute', title: 'echo > /tmp/x' }, ws), { allow: true }, 'shell commands are left to --sandbox');
  assert.deepEqual(insideWorkspace({ kind: 'read', title: 'File', locations: [{ path: join(outside, 'r.txt') }] }, ws), { allow: true }, 'reading keeps its reach');
  assert.equal(realPath(join(ws, 'link', 'n', 'm.txt'), ws), join(realpathSync.native(outside), 'n', 'm.txt'));

  // Over the protocol: allow_once inside, reject_once outside, never "always"; full access refuses even a read.
  const fake = fakeAcp({
    turns: [
      [{ ask: edit(join(ws, 'src', 'a.ts')) }, { ask: edit(join(outside, 'x.txt')) }, said('One of two.'), { reply: { stopReason: 'end_turn' } }],
      [{ ask: { kind: 'read', title: 'File secret.txt', toolCallId: 't9' } }, { reply: { stopReason: 'end_turn' } }],
      [said('Checking the settings.'), { ask: { kind: 'read', title: 'File settings.json' } }, said('I could not read it.'), { reply: { stopReason: 'end_turn' } }],
    ],
  });
  const binary = (await resolveBinary(fake.bin))!;
  const quiet = { info: () => {}, error: () => {} };
  const spec = { cli: 'agy', binary, args: ['acp'], cwd: ws, prompt: 'x', config: () => [], turnUsage: false, log: quiet };
  const editable = await runAcpTurn({ ...spec, policy: insideWorkspace }, () => {}, new AbortController().signal);
  assert.ok(editable.ok, editable.error);
  assert.deepEqual(fake.log().filter((m) => m.result?.outcome).map((m) => m.result.outcome.optionId), ['yes', 'no']);
  const full = await runAcpTurn({ ...spec, policy: refuseAll }, () => {}, new AbortController().signal);
  assert.equal(full.ok, false, 'Harness\'s line alone is not an answer');
  assert.equal(full.text, t().cli.blocked(t().cli.unexpectedAsk('File secret.txt')), 'an empty turn says what Harness refused');
  const events: AgentEvent[] = [];
  const talked = await runAcpTurn({ ...spec, policy: refuseAll }, (e) => events.push(e), new AbortController().signal);
  assert.ok(talked.ok, talked.error);
  assert.equal(talked.text, `Checking the settings.\n\n${t().cli.blocked(t().cli.unexpectedAsk('File settings.json'))}\n\nI could not read it.`, 'the refusal shows where it happened, after earlier text too');
  assert.ok(events.some((e) => e.kind === 'text' && e.newBlock && e.delta.includes('File settings.json')));
});

test('acp: stop cancels the prompt and leaves no process behind; a CLI that ignores the cancel is ended with its tools', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const quiet = { info: () => {}, error: () => {} };
  const tool = { update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', title: 'sleep', status: 'in_progress' } };
  const stopAt = async (fake: ReturnType<typeof fakeAcp>) => {
    const ac = new AbortController();
    const events: AgentEvent[] = [];
    const run = new GeminiAdapter(() => fake.bin, quiet).run({ prompt: 'x', cwd: ws, autonomy: 'full' }, (e) => {
      events.push(e);
      if (e.kind === 'tool') setTimeout(() => ac.abort(), 200);
    }, ac.signal);
    return { out: await run, events };
  };
  const polite = fakeAcp({ turns: [[said('Working'), tool, { waitCancel: true }]] });
  const a = await stopAt(polite);
  assert.equal(a.out.ok, false);
  assert.equal(a.out.error, t().cli.stopped);
  assert.equal(a.out.text, 'Working', 'what was said stays');
  assert.equal(a.out.sessionId, 'S-new');
  assert.equal(polite.log().filter((m) => m.method === 'session/cancel').length, 1);
  assert.equal(polite.log().filter((m) => m.method === 'session/prompt').length, 1, 'no retry after a stop');
  assert.ok(!alive(polite.log()[0].pid), 'the CLI is gone');

  const stubborn = fakeAcp({ turns: [[tool, { hang: true }]] });
  const started = Date.now();
  const b = await stopAt(stubborn);
  assert.equal(b.out.error, t().cli.stopped);
  assert.ok(Date.now() - started < 15_000);
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(!alive(stubborn.log()[0].pid), 'the CLI is ended');
  assert.ok(!alive(Number(readFileSync(join(stubborn.dir, 'tool.pid'), 'utf8'))), 'and so is its tool');
});

test('acp: model and thought level split from the slug the member card pins; a quota notice is an error, not an answer', async () => {
  const opts = [
    { id: 'model', options: [{ value: 'gemini-4-neon' }] },
    { id: 'thought_level', options: [{ group: 'levels', options: [{ value: 'low' }, { value: 'xhigh' }] }] },
  ];
  assert.deepEqual(acpConfig(opts, 'gemini-4-neon-xhigh'), [['model', 'gemini-4-neon'], ['thought_level', 'xhigh']]);
  assert.deepEqual(acpConfig(opts, 'gemini-3.8-flash', 'medium'), [['model', 'gemini-3.8-flash'], ['thought_level', 'medium']]);
  assert.deepEqual(acpConfig([], 'gemini-4-neon-low'), [], 'nothing the CLI does not offer');

  const ws = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const notice = '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 32h18m20s.\n';
  const tool = { update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', title: 'rm', status: 'completed' } };
  const fake = fakeAcp({
    turns: [
      [said(notice), { reply: { stopReason: 'end_turn' } }],
      [said('⚠ Careful: '), tool, said('this deletes files.'), { reply: { stopReason: 'end_turn' } }],
      [said('⚠ Your app got HTTP 429: quota exceeded. '), said('Add a retry.'), { reply: { stopReason: 'end_turn' } }],
    ],
  });
  const events: AgentEvent[] = [];
  const run = () => new GeminiAdapter(() => fake.bin).run({ prompt: 'x', cwd: ws, autonomy: 'full' }, (e) => events.push(e), new AbortController().signal);
  const spent = await run();
  assert.equal(spent.ok, false);
  assert.ok(quotaError(spent.error), 'the orchestrator benches Gemini until the reset');
  assert.ok(!events.some((e) => e.kind === 'text'), 'the notice is not shown as an answer');
  assert.equal(fake.log().filter((m) => m.method === 'session/prompt').length, 1, 'no retry after a quota notice');
  events.length = 0;
  const warned = await run();
  assert.ok(warned.ok);
  assert.equal(warned.text, '⚠ Careful: \n\nthis deletes files.', 'other answers starting with ⚠ are kept');
  assert.deepEqual(events.filter((e) => e.kind === 'text' || e.kind === 'tool').map((e) => e.kind), ['text', 'tool', 'text'], 'in the order they came');
  const about = await run();
  assert.ok(about.ok, 'an answer about someone else\'s quota is an answer');
  assert.equal(about.text, '⚠ Your app got HTTP 429: quota exceeded. Add a retry.');
});

test('acp: a cut-off answer is not a finished one; a broken model reply resumes the conversation, as in print mode', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const fake = fakeAcp({
    turns: [
      [said('The plan is to'), { reply: { stopReason: 'max_tokens' } }],
      [said('Step one'), { reply: { stopReason: 'max_turn_requests' } }],
      [said('Part one.'), { fail: { code: -32603, message: 'Malformed function call: empty arguments' } }],
      [said('OK2'), { reply: { stopReason: 'end_turn' } }],
    ],
  });
  const run = (sessionId?: string) => new GeminiAdapter(() => fake.bin).run({ prompt: 'x', cwd: ws, autonomy: 'full', sessionId }, () => {}, new AbortController().signal);
  const cut = await run();
  assert.equal(cut.ok, false);
  assert.equal(cut.text, 'The plan is to', 'what was written stays');
  assert.equal(cut.error, t().cli.maxTokens('agy'));
  const turns = await run('S-new');
  assert.equal(turns.ok, false);
  assert.equal(turns.error, t().cli.maxTurns('agy'));

  const glitch = await run('S-new');
  assert.ok(glitch.ok, glitch.error);
  assert.equal(glitch.text, 'Part one.\n\nOK2');
  const prompts4 = fake.log().filter((m) => m.method === 'session/prompt').slice(-2);
  assert.equal(prompts4[1].params.sessionId, 'S-new', 'the same conversation');
  assert.equal(prompts4[1].params.prompt[0].text, prompts().glitchGemini);
});

// agy 1.5.30 uses the option constants on the wire and a separate property for Other.
const geminiChoices = [{ const: '1', title: 'Mint' }, { const: '2', title: 'Orange' }];
const geminiChoice = { type: 'string', title: 'Colour?', oneOf: geminiChoices };
const geminiOther = { type: 'string', title: 'Other', description: 'Optional free-form answer to: Colour?' };
const geminiForm = (id: number, props: object = { q1: geminiChoice }, extra: object = {}) => ({
  rpc: { id, method: 'elicitation/create', params: {
    mode: 'form', message: 'Choose', toolCallId: 'form-' + id, requestedSchema: { type: 'object', properties: props }, ...extra,
  } },
});
const formDone = (id: number) => ({ update: { sessionUpdate: 'tool_call_update', toolCallId: 'form-' + id, status: 'completed' } });

test('P01S15C06: multiple forms on the original prompt, interleaved permission, unknown method and tool receipts', async () => {
  const fake = fakeAcp({ turns: [[
    { update: { sessionUpdate: 'tool_call', toolCallId: 'form-1', status: 'pending', title: 'Choose' } },
    { ...geminiForm(1, {
      q1: geminiChoice, q1_other: geminiOther,
      q2: { type: 'array', title: 'Extras?', items: { anyOf: geminiChoices } }, q2_other: geminiOther,
    }), async: true },
    { ...geminiForm(1), async: true },
    { ask: { title: 'Read file', kind: 'read' } },
    { rpc: { id: 90, method: 'mystery', params: geminiForm(1).rpc.params } },
    { update: { sessionUpdate: 'usage_update', used: 77, size: 999 } },
    said('Waiting.'), { awaitReply: 1 }, formDone(11), said('Unrelated.'), formDone(1),
    geminiForm(2, undefined, { _meta: { trace: 'private-metadata' } }), formDone(2), geminiForm(3),
    { update: { sessionUpdate: 'tool_call_update', toolCallId: 'form-3', status: 'failed' } },
    geminiForm(4), { update: { sessionUpdate: 'tool_call_update', toolCallId: 'form-4', status: 'failed' } }, said('Finished.'), { reply: { stopReason: 'end_turn', usage: usage(10, 4) } },
  ]] });
  const msg: ChatMessage = { id: 'm', role: 'agent', status: 'streaming', createdAt: 1, parts: [] };
  const ac = new AbortController();
  const cards = new Questions(() => {
    const fourth = msg.questions?.[3];
    if (fourth?.status === 'waiting') queueMicrotask(() => cards.answer(fourth.id, { cancel: true }));
    const third = msg.questions?.[2];
    if (third?.status === 'waiting') queueMicrotask(() => cards.answer(third.id, { answers: { q1: { options: ['1'] } } }));
    const second = msg.questions?.[1];
    if (second?.status === 'waiting') queueMicrotask(() => cards.answer(second.id, { answers: { q1: { options: ['2'] } } }));
  });
  const events: AgentEvent[] = [];
  const out = await new GeminiAdapter(() => fake.bin).run({
    cwd: fake.dir, autonomy: 'full', prompt: 'Test', askUser: cards.forRun(msg, ac.signal),
  }, (e) => {
    events.push(e);
    if (e.kind === 'text' && e.delta === 'Waiting.') {
      const card = msg.questions?.[0];
      if (!card) return ac.abort();
      cards.answer(card.id, { answers: { q1: { options: ['1'] }, q2: { options: ['Milk'] } } });
      if (card.invalid !== 'q2') return ac.abort();
      cards.answer(card.id, { answers: { q1: { options: [], text: 'Sky' }, q2: { options: ['2', '1'] } } });
      cards.answer(card.id, { cancel: true });
    }
    if (e.kind === 'text' && e.delta === 'Unrelated.' && msg.questions?.[0].status !== 'sending') ac.abort();
  }, ac.signal);
  assert.ok(out.ok, out.error);
  assert.deepEqual(fake.log().find((m) => m.method === 'initialize').params.clientCapabilities, { elicitation: { form: {} } });
  assert.deepEqual(out.usage, { input: 20, output: 5, cached: 10 });
  assert.ok(out.text.includes(t().cli.blocked(t().cli.unexpectedAsk('Read file'))));
  assert.ok(events.some((e) => e.kind === 'tool_done' && e.id === 'form-1' && e.ok));
  assert.deepEqual(msg.questions?.map((q) => q.status), ['answered', 'answered', 'interrupted', 'cancelled']);
  assert.doesNotMatch(JSON.stringify(msg), /private-metadata/);
  assert.ok(events.some((e) => e.kind === 'tool_done' && e.id === 'form-3' && !e.ok));
  assert.ok(events.some((e) => e.kind === 'tool_done' && e.id === 'form-4' && e.ok));
  assert.deepEqual(msg.questions?.[0].questions.map((q) => [q.id, q.multiple, q.allowOther]), [['q1', false, true], ['q2', true, true]]);
  assert.equal(msg.questions?.[1].questions[0].allowOther, false);
  const replies = fake.log().filter((m) => !m.method && m.id !== undefined);
  assert.equal(replies.length, 6);
  assert.deepEqual(replies.find((m) => m.id === 4).result, { action: 'cancel' });
  assert.equal(replies.find((m) => m.id === 90).error.code, -32601);
  assert.equal(replies.find((m) => m.id === 'ask1').result.outcome.optionId, 'no');
  assert.deepEqual(replies.filter((m) => m.id === 1 || m.id === 2).map((m) => m.result), [
    { action: 'accept', content: { q1_other: 'Sky', q2: ['2', '1'] } }, { action: 'accept', content: { q1: '2' } },
  ]);
  assert.equal(fake.log().filter((m) => m.method === 'session/prompt').length, 1);
});

test('P01S15C06: only the active session can ask, unsupported schemas are visible, no replay on load', async () => {
  const fake = fakeAcp({ caps: { loadSession: true }, load: [geminiForm(20)], turns: [[
    geminiForm(21, undefined, { sessionId: 'S-wrong' }), geminiForm(22, undefined, { mode: 'url' }),
    geminiForm(23, { q1: { ...geminiChoice, format: 'password' } }),
    geminiForm(24, { q1: { ...geminiChoice, oneOf: [geminiChoices[0], geminiChoices[0]] } }),
    geminiForm(25, { q1: geminiChoice, unrelated: geminiOther }),
    geminiForm(26, { q1: { type: 'array', items: { anyOf: geminiChoices }, maxItems: 1, title: 'Limited' } }),
    geminiForm(27, undefined, { secret: true, _meta: {} }),
    geminiForm(30, undefined, { _meta: 'unsupported' }),
    geminiForm(28, { q1: geminiChoice, q1_other: geminiOther, q1_other_other: geminiOther }),
    geminiForm(29, { q1: geminiChoice, q1_other: { ...geminiOther, minLength: 5 } }),
    said('Ordinary question?'), { reply: { stopReason: 'end_turn' } },
  ]] });
  const req = { prompt: 'x', cwd: fake.dir, autonomy: 'full' as const, sessionId: 'S-old' };
  const run = (extra: object) => new GeminiAdapter(() => fake.bin).run({ ...req, ...extra }, () => {}, new AbortController().signal);
  let leaked = 0;
  const askUser = () => { leaked++; throw new Error('unexpected card'); };
  const out = await run({ askUser });
  assert.equal(leaked, 0);
  assert.ok(out.ok);
  assert.match(out.text, /Ordinary question\?/);
  assert.ok(out.text.includes(t().question.geminiForm));
  for (let i = 20; i <= 30; i++) assert.equal(fake.log().find((m) => m.id === i && !m.method).error.code, -32602);
  for (const flags of [{}, { side: true, askUser }, { noTools: true, askUser }]) {
    const ordinary = await run(flags);
    assert.equal(leaked, 0);
    assert.ok(ordinary.ok);
    assert.deepEqual(fake.log().filter((m) => m.method === 'initialize').at(-1).params.clientCapabilities, {});
    assert.equal(fake.log().filter((m) => m.id === 22 && !m.method).at(-1).error.code, -32601);
  }
});

test('P01S15C06: identical request and tool ids in two tabs, cancel B and answer A once through the orchestrator', async () => {
  const tabs = [0, 1].map(() => fakeAcp({ turns: [[geminiForm(1), formDone(1), said('Done.'), { reply: { stopReason: 'end_turn' } }]] }));
  const pages: Orchestrator[] = [];
  const runs = tabs.map((fake, index) => askOld(fake.bin, fake.dir, (orch) => {
    const card = orch.conversation.messages.find((m) => m.questions)?.questions?.[0];
    if (!card || card.status !== 'waiting' || pages[index]) return;
    pages[index] = orch;
    if (!pages[0] || !pages[1]) return;
    queueMicrotask(() => {
      const [a, b] = [...pages];
      const first = a.conversation.messages.find((m) => m.questions)!.questions![0];
      const second = b.conversation.messages.find((m) => m.questions)!.questions![0];
      b.questions.answer(first.id, { cancel: true });
      b.questions.answer(second.id, { cancel: true });
      a.questions.answer(first.id, { answers: { q1: { options: ['1'] } } });
    });
  }));
  const results = await Promise.all(runs);
  assert.equal(pages.length, 2);
  assert.ok(results.every((r) => r.sessions === 'S-old' && r.status === 'done'));
  const statuses = pages.map((o) => o.conversation.messages.find((m) => m.questions)!.questions![0].status);
  assert.deepEqual(statuses, ['answered', 'cancelled']);
  assert.deepEqual(tabs.flatMap((f) => f.log().filter((m) => m.id === 1 && m.result).map((m) => m.result.action)), ['accept', 'cancel']);
  for (const f of tabs) assert.equal(f.log().filter((m) => m.method === 'session/prompt').length, 1);

  // Without a desktop recipient, the same full-access session must not advertise cards.
  const hidden = fakeAcp({ turns: [[said('No panel'), { reply: { stopReason: 'end_turn' } }]] });
  assert.equal((await askOld(hidden.bin, hidden.dir)).status, 'done');
  assert.deepEqual(hidden.log().find((m) => m.method === 'initialize').params.clientCapabilities, {});
});

test('P01S15C06: stopping or losing a form interrupts the card without a replacement prompt', async () => {
  for (const mode of ['stop', 'kill', 'disconnect', 'unconfirmed', 'cancel-unconfirmed']) {
    const tail: AcpStep[] = mode === 'stop' ? [{ waitCancel: true }] : mode === 'kill' ? [{ hang: true }]
      : mode === 'disconnect' ? [{ disconnect: true }] : [{ awaitReply: 1 }, { disconnect: true }];
    const fake = fakeAcp({ turns: [
      [{ ...geminiForm(1), async: true }, { rpc: { id: 99, method: 'mystery', params: {} } }, said('Before.'), ...tail],
      [said('Should not run'), { reply: { stopReason: 'end_turn' } }],
    ] });
    const msg: ChatMessage = { id: 'm', role: 'agent', status: 'streaming', createdAt: 1, parts: [] };
    const registry = new Questions(() => {});
    const ac = new AbortController();
    const out = await new GeminiAdapter(() => fake.bin).run({
      cwd: fake.dir, autonomy: 'full', prompt: 'Test', askUser: registry.forRun(msg, ac.signal),
    }, (e) => {
      if (e.kind !== 'text' || e.delta !== 'Before.') return;
      if (mode === 'kill' || mode === 'stop') ac.abort();
      if (mode === 'cancel-unconfirmed' && msg.questions?.length) registry.answer(msg.questions[0].id, { cancel: true });
      if (mode === 'unconfirmed' && msg.questions?.length) registry.answer(msg.questions[0].id, { answers: { q1: { options: ['2'] } } });
    }, ac.signal);
    assert.equal(out.ok, false, mode);
    assert.equal(out.sessionId, 'S-new');
    if (mode === 'kill') await new Promise((r) => setTimeout(r, 500));
    assert.equal(msg.questions?.[0].status, 'interrupted', mode);
    assert.equal(msg.questions?.[0].answers, undefined);
    if (mode === 'kill') assert.ok(!alive(Number(readFileSync(join(fake.dir, 'tool.pid'), 'utf8'))));
    registry.answer(msg.questions![0].id, { answers: { q1: { options: ['1'] } } });
    assert.equal(fake.log().filter((m) => m.id === 1 && m.result).length, mode.endsWith('unconfirmed') ? 1 : 0);
    assert.equal(fake.log().filter((m) => m.method === 'session/cancel').length, ac.signal.aborted ? 1 : 0);
    assert.equal(fake.log().filter((m) => m.method === 'session/prompt').length, 1);
    assert.ok(!alive(fake.log()[0].pid));
  }
});
