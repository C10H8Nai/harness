import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import test from 'node:test';
import { WS, fakeCli, fakeCliSeq, fakeReplyCli } from './helpers';
import { ClaudeAdapter, parseClaudeLimits, parseClaudeUsage } from '../core/agents/claude';
import { CodexAdapter, parseCodexModels, parseCodexRateLimits } from '../core/agents/codex';
import { GeminiAdapter, agyError, outsideDirs, parseAgyModels } from '../core/agents/gemini';
import { resolveLocale, setLocale, t } from '../i18n';
import { Orchestrator, discussionTier, handoffMentions, mentionTaken, parseMentions, teamBrief } from '../core/orchestrator';
import { parsePlan, parseStatus, stripPlanBlock } from '../core/plan';
import { prompts } from '../core/prompts';
import { exhaustedUntil, quotaError } from '../core/quota';
import { manualMembers, registerMembers } from '../core/roster';
import { Router, effectiveUsage, heuristicAssessment, isSmallTalk, quotaPenalty, shiftTier, type RouteContext, type RouterConfig } from '../core/router';
import { AGENT_IDS, AGENT_LABELS, type AgentAdapter, type AgentEvent, type AgentId, type AgentLimits, type Autonomy, type Prefs, type RunInbox, type RunRequest } from '../core/types';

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

test('custom members: the roster grows by checked ids and names; one that waits to be named works only when named', async (t) => {
  t.after(() => registerMembers([]));
  const problems = registerMembers(
    [
      { id: 'LocalQwen', label: 'Qwen' },
      { id: 'localqwen', label: 'Again' },
      { id: 'agy', label: 'Mine' },
      { id: 'ceo', label: 'Boss' },
      { id: 'oc1', label: 'Local Qwen' },
      { id: 'oc2', label: 'Codex' },
      { id: 'local qwen', label: 'Spaced' },
    ],
    mentionTaken,
  );
  assert.deepEqual(problems, [
    { id: 'localqwen', kind: 'taken' },
    { id: 'agy', kind: 'taken' },
    { id: 'ceo', kind: 'taken' },
    { id: 'oc1', kind: 'label' },
    { id: 'oc2', kind: 'label' },
    { id: 'local qwen', kind: 'id' },
  ]);
  assert.deepEqual(AGENT_IDS, ['claude', 'codex', 'gemini', 'localqwen'], 'ids are lower-cased; clashes and bad ids stay out');
  assert.deepEqual(parseMentions('@Qwen and @LocalQwen, and @agy').agents, ['gemini', 'localqwen']);

  registerMembers([{ id: 'localqwen', label: 'Qwen' }, { id: 'helper', label: 'Helper' }], mentionTaken);
  // The built-in three near their quota: a member without one would win every automatic pick if it could take part.
  const spent: AgentLimits = { fiveHour: { usedPercent: 90, resetsAt: now() + 3600 }, updatedAt: now() };
  let limits: Partial<Record<AgentId, AgentLimits>> = { claude: spent, codex: spent, gemini: spent };
  const runs: { agent: AgentId; prompt: string }[] = [];
  const adapters = Object.fromEntries(
    AGENT_IDS.map((id) => [
      id,
      {
        id,
        detect: async () => ({ id, installed: true }),
        async run(req, onEvent) {
          runs.push({ agent: id, prompt: req.prompt });
          // The lead names the member as the settings wrote it; the plan still reaches it.
          const text = req.prompt.includes('team-plan') && !req.prompt.includes('team-status')
            ? `Plan.\n\n\`\`\`team-plan\n${JSON.stringify({ tasks: [{ id: 't1', title: 't1', agent: 'LocalQwen', domain: 'code', tier: 'standard', dependsOn: [], task: 'do t1' }] })}\n\`\`\``
            : `${id}: done`;
          onEvent({ kind: 'text', delta: text });
          return { ok: true, text };
        },
      } satisfies AgentAdapter,
    ]),
  );
  const orch = new Orchestrator({
    adapters,
    router: new Router(() => config, adapters, () => tmpdir()),
    log: { info: () => {}, error: () => {} },
    cwd: () => tmpdir(),
    available: () => [...AGENT_IDS],
    limits: () => limits,
    onLimits: () => {},
    onExhausted: () => {},
    onRunEnd: () => {},
    onChange: () => {},
    onSettled: () => {},
    maxIterations: () => 1,
    hasQueued: () => false,
    maxHandoffs: () => 0,
  });
  const prefs: Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: false };
  const custom = (from: number) => runs.slice(from).map((r) => r.agent).filter((a) => a === 'localqwen' || a === 'helper');

  let from = runs.length;
  await orch.send('Which database fits?', { ...prefs, mode: 'brainstorm' });
  await orch.send('Fix the parser bug', prefs);
  await orch.send('Write the release notes', prefs);
  assert.deepEqual(custom(from), [], 'an unnamed brainstorm and the router call neither');
  from = runs.length;
  await orch.send('@Qwen which database fits?', { ...prefs, mode: 'brainstorm' });
  assert.deepEqual(custom(from), ['localqwen'], 'naming one calls that one only');
  from = runs.length;
  await orch.send('@all which database fits?', prefs);
  assert.deepEqual(custom(from).sort(), ['helper', 'localqwen'], 'everyone means both');

  from = runs.length;
  await orch.send('Build the board screen with tests', { ...prefs, mode: 'team' });
  const lead = runs.slice(from).find((r) => r.prompt.includes('team-plan'))!;
  assert.equal(lead.agent, 'claude', 'nor leads the team');
  assert.match(lead.prompt, /- Qwen \(agent: "localqwen"\): .*Assign it only the tasks that need it/);
  assert.deepEqual(custom(from), ['localqwen'], 'the lead assigns it by its id as written');

  // Left alone because the built-in three are out of quota is not being named: nobody leads.
  limits = Object.fromEntries(['claude', 'codex', 'gemini'].map((a) => [a, { ...spent, exhausted: { until: now() + 3600, message: 'limit' } }]));
  from = runs.length;
  await orch.send('Build the settings page with tests', { ...prefs, mode: 'team' });
  assert.deepEqual(runs.slice(from).map((r) => r.agent), []);
  assert.deepEqual(manualMembers(['localqwen', 'helper'], ['localqwen', 'helper']), [], 'a team named of them alone may be led by one');

  // Removed later, its answers still say who wrote them.
  registerMembers([]);
  assert.equal(AGENT_LABELS.localqwen, 'localqwen');
});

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

test('i18n: Traditional Chinese follows the setting or VS Code, and keeps the markers the orchestrator parses', () => {
  assert.equal(resolveLocale('auto', 'zh-tw'), 'zh-tw');
  assert.equal(resolveLocale('auto', 'zh-TW'), 'zh-tw');
  assert.equal(resolveLocale('auto', 'zh-cn'), 'en');
  assert.equal(resolveLocale('zh-tw', 'en'), 'zh-tw');
  assert.equal(resolveLocale('en', 'zh-tw'), 'en');

  const marker = (text: string) => text.split('\n').filter((l) => /^(\[CEO\]: |```|\{")/.test(l)).map((l) => l.replace(/"(title|task|reason)": "[^"]*"/g, '"$1": ""'));
  const english = [prompts().lead('goal', 'roster'), prompts().report('goal', 2, 'tasks', 'roster')].map(marker);

  setLocale('zh-tw');
  try {
    assert.match(teamBrief('codex', '/p'), /^你是 Codex，是一個 AI agent 團隊的成員/);
    assert.match(router.roster(ctx()), /- Claude（agent: "claude"）：架構與程式庫中複雜的.*訂閱額度已用 0%。/);
    assert.equal(heuristicAssessment('').reason, '依文字判斷');
    assert.equal(t().composer.autonomy.full.label, '完全存取');
    const chinese = [prompts().lead('goal', 'roster'), prompts().report('goal', 2, 'tasks', 'roster')].map(marker);
    assert.deepEqual(chinese, english, 'the [CEO] label and the team-plan / team-status blocks are the same in every language');
    assert.equal(english[0][0], '[CEO]: goal');
    assert.ok(english[1].includes('```team-status'));
  } finally {
    setLocale('en');
  }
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
  assert.deepEqual(router.modelFor('gemini', 'standard'), { model: 'gemini-4-hydrogen-low', effort: 'low' });
});

test('router: a mention keeps the tier of the agent\'s ongoing work', () => {
  const c: RouteContext = { ...ctx(), profile: 'balanced', autonomy: 'auto', recent: '', cwd: '' };
  const followUp = 'ты можешь продолжать свою часть работы или нет?';
  assert.equal(router.forAgent('gemini', followUp, c).model, 'gemini-4-hydrogen-low');
  assert.equal(router.forAgent('gemini', followUp, c, undefined, 'hard').model, 'gemini-4-hydrogen-medium');
  assert.equal(router.forAgent('gemini', 'спасибо!', c, undefined, 'hard').tier, 'trivial');
  assert.equal(router.forAgent('gemini', `вопрос критический, ${followUp}`, c, undefined, 'standard').model, 'gemini-4-hydrogen-high');
  assert.equal(router.forAgent('gemini', followUp, { ...c, profile: 'max' }).tier, 'standard');
});

test('router: an effort the CEO pinned replaces the tier\'s effort, the way a pinned model does', () => {
  const c: RouteContext = { ...ctx(), profile: 'balanced', autonomy: 'auto', recent: '', cwd: '' };
  const plain = router.forAgent('claude', 'hi', c);
  assert.equal(plain.effort, router.modelFor('claude', plain.tier).effort);
  assert.notEqual(plain.effort, 'xhigh');

  const pinned: RouteContext = { ...c, models: { claude: 'opus' }, efforts: { claude: 'xhigh' } };
  const route = router.forAgent('claude', 'hi', pinned);
  assert.deepEqual([route.model, route.effort, route.tier], ['opus', 'xhigh', plain.tier]);
  assert.equal(router.forAgent('claude', 'hi', pinned, 'hard').effort, 'xhigh', 'a stronger rerun keeps the pinned effort');

  const other = router.forAgent('codex', 'hi', pinned);
  assert.equal(other.effort, router.modelFor('codex', other.tier).effort, 'agents without a pin keep the tier\'s effort');
});

test("discussions: the moderator gets tools; only the router's classifier runs without them", async () => {
  const runs: string[] = [];
  const log = { info: (m: string) => m.startsWith('$ ') && runs.push(m), error: () => {} };
  const claude = new ClaudeAdapter(() => fakeCli('claude-stream.jsonl'), log);
  const gemini = new GeminiAdapter(() => fakeCli('gemini-stream.jsonl'), log);
  const cwd = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const run = (adapter: ClaudeAdapter | GeminiAdapter, autonomy: Autonomy, noTools?: boolean) =>
    adapter.run({ prompt: 'x', cwd, autonomy, ephemeral: true, noTools }, () => {}, new AbortController().signal);
  const outs = [await run(claude, 'readonly'), await run(claude, 'full'), await run(claude, 'readonly', true), await run(gemini, 'full'), await run(gemini, 'full', true)];
  for (const out of outs) assert.ok(out.ok, out.error);
  assert.match(runs[0], /--no-session-persistence/, 'a synthesis still leaves no session behind');
  assert.match(runs[0], /--allowedTools Read/, 'a read-only synthesis may read files');
  assert.doesNotMatch(runs[0], /--tools/);
  assert.match(runs[1], /--permission-mode bypassPermissions/, 'the discussion setting reaches the moderator');
  assert.match(runs[2], /--tools (''|""|) --strict-mcp-config/, 'the classifier has no tools');
  assert.match(runs[3], /--dangerously-skip-permissions/);
  assert.doesNotMatch(runs[4], /--dangerously-skip-permissions/, 'a CLI that cannot drop its tools runs read-only');

  setLocale('en');
  assert.match(prompts().brainstorm('q'), /read the project files but not change them/);
  assert.match(prompts().brainstorm('q', 'full'), /run commands.*don't change files unless/);
  assert.match(prompts().debate('q', 'auto'), /don't change files unless/);
  assert.match(prompts().synthesis('q', 'a'), /Open project files only to check a specific claim/);
});

test("discussions: answers, reruns and the summary use the current brainstorm setting, not the panel's", async () => {
  const calls: { agent: AgentId; req: RunRequest }[] = [];
  const fake = (id: AgentId): AgentAdapter => ({
    id,
    detect: async () => ({ id, installed: true }),
    run: async (req) => {
      calls.push({ agent: id, req });
      return { ok: true, text: `${id} answer`, sessionId: `${id}-session` };
    },
  });
  const adapters = { claude: fake('claude'), codex: fake('codex'), gemini: fake('gemini') };
  let level: Autonomy = 'full';
  const orch = new Orchestrator({
    adapters,
    router: new Router(() => config, adapters, () => tmpdir()),
    log: { info: () => {}, error: () => {} },
    cwd: () => tmpdir(),
    available: () => ['claude', 'codex'],
    limits: () => ({}),
    onLimits: () => {},
    onExhausted: () => {},
    onRunEnd: () => {},
    onChange: () => {},
    onSettled: () => {},
    maxIterations: () => 1,
    maxHandoffs: () => 0,
    hasQueued: () => false,
    discussionAutonomy: () => level,
  });
  const panel: Prefs = { mode: 'brainstorm', profile: 'balanced', autonomy: 'readonly', autopilot: false };
  await orch.send('what next?', panel);
  assert.deepEqual(calls.map((c) => c.req.autonomy), ['full', 'full', 'full'], 'two answers and the summary');
  assert.ok(calls[2].req.ephemeral && !calls[2].req.noTools, 'the summary is one-shot, with tools');

  // The CEO lowers the setting and opens the panel up: reruns follow the setting.
  level = 'readonly';
  calls.length = 0;
  const work: Prefs = { ...panel, mode: 'auto', autonomy: 'full' };
  await orch.rerun(orch.conversation.messages.find((m) => m.kind === 'brainstorm')!.id, work, true);
  await orch.rerun(orch.conversation.messages.find((m) => m.kind === 'synthesis')!.id, work, false);
  const [again, summary] = calls;
  assert.equal(again.req.autonomy, 'readonly');
  assert.equal(summary.req.autonomy, 'readonly');
  assert.ok(summary.req.ephemeral && !summary.req.sessionId, "a rebuilt summary does not resume the moderator's chat");
  assert.match(summary.req.prompt, /claude answer[\s\S]*codex answer|codex answer[\s\S]*claude answer/, "it is built from the round's answers");
  assert.equal(summary.req.prompt.match(/claude answer/g)?.length, 1, 'one answer per participant');
});

test('discussions and reviews run on strong models', () => {
  assert.equal(discussionTier('как назвать проект?', 'balanced'), 'hard');
  assert.equal(router.modelFor('gemini', discussionTier('как назвать проект?', 'balanced')).model, 'gemini-4-hydrogen-medium');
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
    { prompt: 'x', cwd: WS, autonomy: 'readonly' },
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
  // Replays the recorded run: its first step, then the echo of the message written after it, then the rest once a
  // second message comes, which it never echoes. Left running, it would answer that one in another turn.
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
  if (got.length === 2) console.log(lines[4]);
  if (got.length === 3) {
    console.log(lines.slice(5).join('\\n'));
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

  assert.equal(await box.write!('Change of plan: skip 2.txt for now. Read 3.txt next, then 2.txt.'), 'adopted', 'echoed after its step');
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
    { prompt: 'x', cwd: WS, autonomy: 'readonly', ephemeral: true },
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
    { prompt: 'x', cwd: WS, autonomy: 'auto', model: 'gemini-3.8-flash-low' },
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
    new GeminiAdapter(() => fakeCli('gemini-resumed.jsonl')).run({ prompt: 'x', cwd: WS, autonomy: 'readonly', sessionId }, () => {}, new AbortController().signal);
  const resumed = await run('f11ee94a-190a-45c1-9436-ca8bca53ae17');
  assert.ok(resumed.ok, resumed.error);
  assert.deepEqual(resumed.usage, { input: 8672, output: 2, cached: 0 }, 'the result says 16342: both runs of the conversation');

  const failed = await new GeminiAdapter(() => fakeCli('gemini-quota.jsonl')).run(
    { prompt: 'x', cwd: WS, autonomy: 'auto', sessionId: 'old' },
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
  const run = (bin: string) => new GeminiAdapter(() => bin, log).run({ prompt: 'x', cwd: WS, autonomy: 'readonly' }, () => {}, new AbortController().signal);

  const out = await run(fakeCliSeq(['gemini-malformed.jsonl', 'gemini-resumed.jsonl']));
  assert.ok(out.ok, out.error);
  assert.equal(out.text, 'OK2');
  assert.deepEqual(out.usage, { input: 30126 + 8672, output: 331 + 2, cached: 0 }, 'both attempts are one reply');
  assert.equal(runs.length, 2);
  assert.match(runs[1], /--conversation f11ee94a-190a-45c1-9436-ca8bca53ae17/);
  assert.match(runs[1], /--settings \S*write_file\(\*\)/, 'the retry keeps the read-only flags');
  assert.doesNotMatch(runs[0], /--mode plan/, 'plan mode drafts a plan and waits for an approval instead of answering');

  runs.length = 0;
  const stuck = await run(fakeCliSeq(['gemini-malformed.jsonl']));
  assert.equal(stuck.ok, false);
  assert.match(stuck.error ?? '', /Malformed function call/);
  assert.doesNotMatch(stuck.error ?? '', /AGY_ERROR/);
  assert.equal(runs.length, 3, 'two retries, then the error goes to the chat');
});

test('gemini (agy) adapter: read-only runs deny writes, shell and MCP by rule instead of plan mode', async () => {
  const runs: string[] = [];
  const log = { info: (m: string) => m.startsWith('$ ') && runs.push(m), error: () => {} };
  const gemini = new GeminiAdapter(() => fakeCli('gemini-stream.jsonl'), log);
  const cwd = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  for (const autonomy of ['readonly', 'full'] as const) {
    const out = await gemini.run({ prompt: 'x', cwd, autonomy }, () => {}, new AbortController().signal);
    assert.ok(out.ok, out.error);
  }
  for (const rule of ['write_file(*)', 'command(*)', 'mcp(*)']) assert.ok(runs[0].includes(rule), rule);
  assert.doesNotMatch(runs[0], /--mode plan|--dangerously-skip-permissions/);
  assert.doesNotMatch(runs[1], /--settings/, 'full access stays as it is');
});

test('gemini (agy) adapter: an old error that agy repeats in the result does not fail a run that answered', async () => {
  // Recorded live with agy 1.4.12: the conversation hit "stream idle timeout" 11 days earlier; this run answered
  // "OK" and exited 0, yet the result says status ERROR, that old error and finished_reason "error".
  const runs: string[] = [];
  const log = { info: (m: string) => m.startsWith('$ ') && runs.push(m), error: () => {} };
  const out = await new GeminiAdapter(() => fakeCliSeq(['gemini-stale-error.jsonl']), log).run(
    { prompt: 'x', cwd: WS, autonomy: 'auto', sessionId: '9e2bf144-848b-4fe4-87a5-2666bb4704af' },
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
    new GeminiAdapter(() => bin, log).run({ prompt: 'x', cwd: WS, autonomy: 'auto', sessionId: '99572dd6-0dc7-4015-9d24-268783d4cebd' }, () => {}, new AbortController().signal);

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
  // The log quotes an argument with backslashes (Windows paths) the way JSON does.
  const arg = (p: string) => (/[\s"'$`\\]/.test(p) ? JSON.stringify(p) : p);
  assert.ok(runs[0].includes(`--add-dir ${arg(out)} --add-dir ${arg(docs)}`), runs[0]);
  await run('а теперь сравни со скриншотами', 'readonly', first.sessionId);
  assert.ok(runs[1].includes(`--add-dir ${arg(out)}`), 'the conversation remembers the folders');
  await run(prompt, 'auto');
  assert.doesNotMatch(runs[2], /--add-dir/, 'the sandbox stays as it is');
});

test('gemini (agy) adapter: the folders a prompt names are found on Windows too, and in quoted paths with spaces', () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-named-'));
  // "My" exists next to "My Pictures": a pass that stopped at the space would name it.
  const [ws, out, pics, my, docs] = ['ws', 'Downloads', 'My Pictures', 'My', 'docs'].map((d) => join(root, d));
  for (const d of [ws, out, pics, my, docs]) mkdirSync(d, { recursive: true });
  writeFileSync(join(out, 'a.png'), '');
  writeFileSync(join(pics, 'shot 1.png'), '');
  writeFileSync(join(docs, 'b.txt'), '');
  writeFileSync(join(ws, 'in.png'), '');

  // The composer inserts dropped files in backticks, with the platform's own separators.
  assert.deepEqual(outsideDirs(`compare \`${join(pics, 'shot 1.png')}\` with ${join(out, 'a.png')}, please`, ws), [pics, out]);
  assert.deepEqual(outsideDirs(`\`${join(pics, 'shot 1.png')}\``, ws), [pics], 'the part before the space is not taken for another path');
  assert.deepEqual(outsideDirs(`see "${join(pics, 'shot 1.png')}"`, ws), [pics], 'the double quotes of "Copy as path"');
  assert.deepEqual(outsideDirs(`run \`${join(out, 'a.png')} ${join(docs, 'b.txt')}\``, ws), [out, docs], 'backticks around several paths are not one path');
  assert.deepEqual(outsideDirs(`\`${join(ws, 'in.png')}\` and \`in.png\` and \`/model\``, ws), [], 'inside the workspace, relative, or not a file');
  assert.deepEqual(outsideDirs(`${homedir()} and \`${homedir()}\``, ws), [], 'the home folder stays closed');
  const dotFolder = readdirSync(homedir()).find((name) => name.startsWith('.') && statSync(join(homedir(), name)).isDirectory());
  if (dotFolder) assert.deepEqual(outsideDirs(`\`${join(homedir(), dotFolder)}\``, ws), [], `a dot-folder of the home folder stays closed (${dotFolder})`);

  if (sep === '\\') {
    const otherCase = out[0] === out[0].toLowerCase() ? out[0].toUpperCase() + out.slice(1) : out[0].toLowerCase() + out.slice(1);
    assert.deepEqual(outsideDirs(`${join(out, 'a.png')} and ${join(otherCase, 'a.png')}`, ws), [out], 'one folder spelled with another drive-letter case');
    const slashes = out.split(sep).join('/');
    assert.deepEqual(outsideDirs(`see ${slashes}/a.png`, ws), [out], 'forward slashes');
    assert.deepEqual(outsideDirs(`see file:///${slashes}/a.png.`, ws), [out], 'a file link');
    assert.deepEqual(outsideDirs(`${process.env.SystemRoot}\\System32\\drivers\\etc\\hosts and C:\\ and ${join(homedir(), 'AppData', 'Roaming')}`, ws), [], 'system and settings folders');
  }
});

test('gemini (agy) adapter: --effort only for model slugs that do not carry one', async () => {
  // agy refuses "--model gemini-4-neon-xhigh --effort low": the slug already fixes the effort.
  const runs: string[] = [];
  const log = { info: (m: string) => m.startsWith('$ ') && runs.push(m), error: () => {} };
  const gemini = new GeminiAdapter(() => fakeCli('gemini-stream.jsonl'), log);
  const cwd = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  for (const model of ['gemini-4-argon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-max', 'gemini-4-argon']) {
    const out = await gemini.run({ prompt: 'x', cwd, autonomy: 'auto', model, effort: 'low' }, () => {}, new AbortController().signal);
    assert.ok(out.ok, out.error);
  }
  assert.deepEqual(runs.map((r) => r.includes('--effort low')), [false, false, false, true]);
});
