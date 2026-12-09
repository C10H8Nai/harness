import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fakeCli, fakeCliSeq, fakeReplyCli } from './helpers';
import { ClaudeAdapter, parseClaudeLimits, parseClaudeUsage } from '../core/agents/claude';
import { CodexAdapter, parseCodexModels, parseCodexRateLimits } from '../core/agents/codex';
import { GeminiAdapter, agyError, outsideDirs, parseAgyModels } from '../core/agents/gemini';
import { resolveLocale, setLocale, t } from '../i18n';
import { Orchestrator, discussionTier, handoffMentions, mergeBackground, parseMentions, teamBrief } from '../core/orchestrator';
import { parsePlan, parseStatus, stripPlanBlock } from '../core/plan';
import { exhaustedUntil, quotaError } from '../core/quota';
import { Router, effectiveUsage, heuristicAssessment, isSmallTalk, quotaPenalty, shiftTier, type RouteContext, type RouterConfig } from '../core/router';
import type { AgentAdapter, AgentEvent, AgentId, AgentLimits, Autonomy, ChatMessage, RunInbox, RunRequest, ToolPart } from '../core/types';
import { prompts } from '../core/prompts';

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

test('claude adapter: a message written mid-turn counts only when echoed before the result (P01S04C03)', async () => {
  // Replays the recorded run: its first step, then the echo of the message written after it with the words that follow
  // in the same read, then the rest once a second message comes, which it never echoes. Left running, it would answer
  // that one in another turn.
  const dir = mkdtempSync(join(tmpdir(), 'harness-steer-'));
  const bin = join(dir, 'cli');
  const lines = readFileSync(join(__dirname, '../src/test/fixtures/claude-steer.jsonl'), 'utf8').trim().split('\n');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const lines = ${JSON.stringify(lines)};
const got = [];
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
  got.push(JSON.parse(l));
  require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'stdin.json'))}, JSON.stringify(got));
  if (got.length === 1) console.log(lines.slice(0, 4).join('\\n'));
  if (got.length === 2) console.log(lines.slice(4, 7).join('\\n'));
  if (got.length === 3) {
    console.log(lines.slice(7).join('\\n'));
    setTimeout(() => (console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'another turn' })), process.exit(0)), 3000);
  }
});
`,
  );
  chmodSync(bin, 0o755);
  if (process.platform === 'win32') writeFileSync(`${bin}.cmd`, '@node "%~dp0cli" %*\r\n');
  const box: RunInbox = {};
  const events: AgentEvent[] = [];
  const started = Date.now();
  const run = new ClaudeAdapter(() => bin).run({ prompt: 'read the files', cwd: dir, autonomy: 'full', inbox: box }, (e) => events.push(e), new AbortController().signal);
  while (!events.some((e) => e.kind === 'tool_done')) await new Promise((r) => setTimeout(r, 10));

  const said = () => events.filter((e) => e.kind === 'text').length;
  let saidWhenTaken = -1;
  const how = box.write!('Change of plan: skip 2.txt for now. Read 3.txt next, then 2.txt.', () => (saidWhenTaken = said()));
  assert.equal(await how, 'adopted', 'echoed after its step');
  assert.deepEqual([saidWhenTaken, said()], [0, 1], 'taken in at the echo, before the words read with it (P01S04C06)');
  const late = box.write!('one more');
  const out = await run;
  assert.equal(await late, 'missed', 'the turn ended first');
  assert.ok(out.ok, out.error);
  assert.match(out.text, /^I read the three files in the order you changed to/, 'the turn\'s result stands');
  assert.ok(Date.now() - started < 2500, 'the process was ended, not left to start another turn');
  assert.equal(box.write, undefined, 'nothing is written after the run');
  const got = JSON.parse(readFileSync(join(dir, 'stdin.json'), 'utf8'));
  assert.deepEqual(got[0], { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'read the files' }] }, parent_tool_use_id: null, session_id: '' });
  assert.equal(got.length, 3);
  assert.equal(events.filter((e) => e.kind === 'text' && /another turn/.test(e.delta)).length, 0);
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

test('claude adapter (P01S14): the turns background tasks wake after the result show, once each; commands tell what they do', async () => {
  // Recorded: a foreground command, tasks A and B sent to the background, the turn's result; B fails and wakes a turn,
  // A completes and wakes another. The run takes messages mid-turn, as every chat run does.
  const events: AgentEvent[] = [];
  const out = await new ClaudeAdapter(() => fakeCli('claude-background.jsonl')).run(
    { prompt: 'x', cwd: tmpdir(), autonomy: 'readonly', inbox: {} },
    (e) => events.push(e),
    new AbortController().signal,
  );
  assert.ok(out.ok, out.error);
  const said = events.flatMap((e) => (e.kind === 'text' ? [e.delta] : [])).join('');
  for (const words of ['等待两个后台任务完成。', 'Task A is still running', 'Task A completed with exit code 0']) {
    assert.equal(said.split(words).length, 2, `once: ${words}`);
  }
  assert.equal(out.text, 'Task A completed with exit code 0 (printed `A-done`), and Task B failed with exit code 3.', 'the last turn decides');
  assert.deepEqual(
    events.flatMap((e) => (e.kind === 'tool' ? [e.detail] : [])),
    ['Print start', 'Task A', 'Task B'],
    'a command shows its description',
  );
  assert.deepEqual(
    events.flatMap((e) => (e.kind === 'turn' ? [e.ended] : [])),
    [true, false, true, false, true],
    'each result ends a turn; a woken turn begins',
  );
  const run = { background: [] } as unknown as ChatMessage;
  for (const e of events) if (e.kind === 'background') mergeBackground(run, e);
  assert.deepEqual(
    run.background!.map((x) => [x.id, x.description, x.status, !!x.toolId]),
    [
      ['b2ph0tz5w', 'Task A', 'completed', true],
      ['bc0bjh19u', 'Task B', 'failed', true],
    ],
  );
  assert.equal(out.usage?.output, 541 + 122 + 36, "every turn's tokens");
});

test('claude adapter (P01S14): a message waiting when the turn ends is read by the next turn while background tasks run, as read late', async () => {
  // The stand-in ends its turn right after the message arrives, takes it in afterwards (background work keeps it going),
  // then is woken by the task's end. Ending the process at the result would have ended the task too.
  const dir = mkdtempSync(join(tmpdir(), 'harness-bg-steer-'));
  const bin = join(dir, 'cli');
  const line = (o: object) => JSON.stringify(o);
  const text = (t: string) => line({ type: 'assistant', message: { id: `m-${t}`, content: [{ type: 'text', text: t }] } });
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const out = (...l) => console.log(l.join('\\n'));
let n = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
  n++;
  if (n === 1) {
    out(${JSON.stringify(line({ type: 'system', subtype: 'init', session_id: 'S1' }))},
      ${JSON.stringify(line({ type: 'system', subtype: 'task_started', task_id: 'X', tool_use_id: 'tx', description: 'Tests', is_backgrounded: true }))},
      ${JSON.stringify(text('Tests started.'))});
  }
  if (n === 2) {
    const steer = JSON.parse(l).message;
    out(${JSON.stringify(line({ type: 'result', subtype: 'success', result: 'Tests started.' }))});
    setTimeout(() => {
      out(JSON.stringify({ type: 'user', message: steer, isReplay: true }), ${JSON.stringify(text('Noted the change.'))},
        ${JSON.stringify(line({ type: 'result', subtype: 'success', result: 'Noted the change.' }))},
        ${JSON.stringify(line({ type: 'system', subtype: 'task_notification', task_id: 'X', status: 'completed' }))},
        ${JSON.stringify(line({ type: 'system', subtype: 'init', session_id: 'S1' }))}, ${JSON.stringify(text('Tests passed.'))},
        ${JSON.stringify(line({ type: 'result', subtype: 'success', result: 'Tests passed.' }))});
      process.exit(0);
    }, 300);
  }
});
`,
  );
  chmodSync(bin, 0o755);
  if (process.platform === 'win32') writeFileSync(`${bin}.cmd`, '@node "%~dp0cli" %*\r\n');
  const box: RunInbox = {};
  const events: AgentEvent[] = [];
  const run = new ClaudeAdapter(() => bin).run({ prompt: 'run the tests', cwd: dir, autonomy: 'full', inbox: box }, (e) => events.push(e), new AbortController().signal);
  while (!events.some((e) => e.kind === 'background')) await new Promise((r) => setTimeout(r, 10));
  const takes: boolean[] = [];
  const how = box.write!('Also run the slow ones.', (late) => takes.push(late));
  const out = await run;
  assert.equal(await how, 'late', 'read once, by this run, but not in the turn it was written into');
  assert.deepEqual(takes, [true]);
  assert.equal(events.flatMap((e) => (e.kind === 'text' ? [e.delta] : [])).join(' '), 'Tests started. Noted the change. Tests passed.');
  assert.ok(out.ok, out.error);
  assert.equal(out.text, 'Tests passed.');
});

test('claude adapter (P01S14): a turn a background task woke that breaks off before its own result fails the run', async () => {
  // The recorded run cut off in the turn task B's failure woke: the first turn's result is not the run's.
  const dir = mkdtempSync(join(tmpdir(), 'harness-bg-cut-'));
  const bin = join(dir, 'cli');
  const fixture = join(__dirname, '../src/test/fixtures/claude-background.jsonl');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
require('node:readline').createInterface({ input: process.stdin }).once('line', () => {
  const lines = require('node:fs').readFileSync(${JSON.stringify(fixture)}, 'utf8').split('\\n').slice(0, 85);
  process.stdout.write(lines.join('\\n') + '\\n', () => process.exit(1));
});
`,
  );
  chmodSync(bin, 0o755);
  if (process.platform === 'win32') writeFileSync(`${bin}.cmd`, '@node "%~dp0cli" %*\r\n');
  const events: AgentEvent[] = [];
  const out = await new ClaudeAdapter(() => bin).run({ prompt: 'x', cwd: dir, autonomy: 'readonly', inbox: {} }, (e) => events.push(e), new AbortController().signal);
  assert.match(events.flatMap((e) => (e.kind === 'text' ? [e.delta] : [])).join(''), /Task B failed/, 'the woken turn began');
  assert.equal(out.ok, false);
  assert.equal(out.error, t().cli.exited('claude', 1));
});

test('background tasks (P01S14): counted while they run, each end kept once; tool times; unknown after a reload; a retry after a stop carries on', async () => {
  let next!: () => void;
  const step = () => new Promise<void>((r) => (next = r));
  const asked: RunRequest[] = [];
  // Set by the last parts of this test: how the runs from there on go.
  let then: ((req: RunRequest, signal: AbortSignal) => Promise<object>) | undefined;
  let members: AgentId[] = ['claude'];
  const claude = {
    id: 'claude',
    detect: async () => ({ id: 'claude', installed: true }),
    async run(req: RunRequest, onEvent: (e: AgentEvent) => void, signal: AbortSignal) {
      asked.push(req);
      onEvent({ kind: 'session', id: 'S1' });
      if (then) return then(req, signal);
      if (asked.length > 1) {
        // Later runs fail at once, or send a task to the background and wait until stopped; a retry just answers.
        if (/fail/.test(req.prompt)) return { ok: false, text: '', error: 'boom', sessionId: 'S1' };
        if (req.prompt.includes(prompts().retryStopped)) return { ok: true, text: 'Carried on.', sessionId: 'S1' };
        onEvent({ kind: 'background', id: 'C', description: 'Task C', status: 'running' });
        await new Promise<void>((r) => signal.addEventListener('abort', () => r()));
        return { ok: false, text: '', sessionId: 'S1' };
      }
      onEvent({ kind: 'tool', id: 't1', name: 'PowerShell', detail: 'Run the tests' });
      await step();
      onEvent({ kind: 'tool_done', id: 't1', ok: true });
      onEvent({ kind: 'background', id: 'A', description: 'Task A', status: 'running', toolId: 'ta' });
      onEvent({ kind: 'background', id: 'B', description: 'Task B', status: 'running', toolId: 'tb' });
      onEvent({ kind: 'turn', ended: true });
      await step();
      onEvent({ kind: 'background', id: 'B', status: 'failed' });
      await step();
      // A repeated notice and a late start don't undo how B ended.
      onEvent({ kind: 'background', id: 'B', status: 'failed' });
      onEvent({ kind: 'background', id: 'B', description: 'late', status: 'running' });
      onEvent({ kind: 'background', id: 'A', status: 'completed' });
      onEvent({ kind: 'turn', ended: false });
      onEvent({ kind: 'text', delta: 'A completed, B failed.' });
      return { ok: true, text: '', sessionId: 'S1' };
    },
  } as unknown as AgentAdapter;
  const adapters = { claude, codex: claude, gemini: claude } as Record<AgentId, AgentAdapter>;
  const orch = new Orchestrator({
    adapters,
    router: new Router(() => ({ classifier: 'heuristic', affinity: {}, models: {}, strengths: {} }), adapters, () => tmpdir()),
    log: { info: () => {}, error: () => {} },
    cwd: () => tmpdir(),
    available: () => members,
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
  const prefs = { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: false } as const;
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(ok());
  };
  const runs = () => orch.conversation.messages.filter((m) => m.agent === 'claude');
  const tool = () => runs()[0].parts.find((p): p is ToolPart => p.type === 'tool')!;

  const first = orch.send('@claude run the tests', prefs);
  await until(() => !!runs()[0]?.parts.length);
  assert.deepEqual([tool().status, typeof tool().startedAt, tool().endedAt], ['running', 'number', undefined], 'a tool running has a start');
  next();
  await until(() => !!runs()[0].turnEnded);
  assert.ok(tool().endedAt! >= tool().startedAt!, 'and an end once done');
  assert.deepEqual(orch.backgroundRunning(), { claude: 2 });
  const saved = structuredClone(orch.conversation);
  next();
  await until(() => orch.backgroundRunning().claude === 1);
  next();
  await first;
  const done = runs()[0];
  assert.deepEqual(orch.backgroundRunning(), {});
  assert.deepEqual(done.background!.map((x) => [x.id, x.description, x.status]), [
    ['A', 'Task A', 'completed'],
    ['B', 'Task B', 'failed'],
  ]);
  assert.deepEqual([done.status, done.turnEnded], ['done', undefined]);

  // Reopened from a save made while both ran: their process is gone with the window.
  orch.load(saved);
  assert.deepEqual(runs()[0].background!.map((x) => x.status), ['unknown', 'unknown']);
  assert.deepEqual([orch.backgroundRunning(), runs()[0].turnEnded], [{}, undefined]);

  // Stopped while a task runs: the task ends with the process; the retry carries the work on.
  const second = orch.send('@claude start the slow tests', prefs);
  await until(() => orch.backgroundRunning().claude === 1);
  orch.stop();
  await second;
  const stopped = runs().at(-1)!;
  assert.deepEqual([stopped.status, stopped.background![0].status], ['stopped', 'stopped']);
  await orch.rerun(stopped.id, prefs, false);
  const retry = runs().at(-1)!;
  assert.equal(retry.route?.reason, t().reasons.retryStopped);
  assert.ok(asked.at(-1)!.prompt.includes(prompts().retryStopped), 'the agent is told it was stopped, not that it failed');
  // A failed run is retried as before.
  await orch.send('@claude fail now', prefs);
  const failed = runs().at(-1)!;
  assert.equal(failed.status, 'error');
  await orch.rerun(failed.id, prefs, false);
  assert.equal(runs().at(-1)!.route?.reason, t().reasons.retry);
  assert.ok(asked.at(-1)!.prompt.includes(prompts().retry));

  // Sent ahead and read only in a later turn (background work kept the process going): it joins the chat once, marked
  // as read late, and isn't read again after the run.
  then = (req) =>
    new Promise((done) => {
      req.inbox!.write = async (_text, taken) => {
        taken?.(true);
        done({ ok: true, text: 'Read it.', sessionId: 'S1' });
        return 'late';
      };
    });
  const long = orch.send('@claude run the long job', prefs);
  await until(() => !!asked.at(-1)!.inbox?.write);
  const ran = asked.length;
  assert.ok(orch.hang('late-1', 'Also the slow ones.', 'claude', Date.now()));
  assert.equal(await orch.steer('late-1', 'claude'), 'late');
  await long;
  const read = orch.conversation.messages.filter((m) => m.role === 'user' && m.parts.some((p) => p.type === 'text' && p.text === 'Also the slow ones.'));
  assert.deepEqual(read.map((m) => [m.steered, m.steeredLate]), [[['claude'], ['claude']]]);
  assert.deepEqual([orch.conversation.followups, asked.length], [undefined, ran], 'not read again after the run');

  // A lead stopped while planning: the plan is made again, the lead told it was stopped.
  members = ['claude', 'codex'];
  const team = { ...prefs, mode: 'team' } as const;
  let plans = 0;
  then = (_req, signal) =>
    plans++
      ? Promise.resolve({ ok: true, text: 'Planned again.', sessionId: 'S1' })
      : new Promise((done) => signal.addEventListener('abort', () => done({ ok: false, text: '', sessionId: 'S1' })));
  const planned = asked.length;
  const goal = orch.send('plan the release', team);
  await until(() => asked.length > planned);
  orch.stop();
  await goal;
  const plan = orch.conversation.messages.at(-1)!;
  assert.deepEqual([plan.kind, plan.status], ['plan', 'stopped']);
  await orch.rerun(plan.id, team, false);
  const again = orch.conversation.messages.filter((m) => m.kind === 'plan').at(-1)!;
  assert.equal(again.route?.reason, t().reasons.retryStopped);
  assert.ok(asked.at(-1)!.prompt.includes(prompts().retryStopped), 'the lead is told it was stopped');
});
