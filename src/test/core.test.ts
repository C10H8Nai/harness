import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fakeCli, fakeCliSeq, fakeReplyCli } from './helpers';
import { ClaudeAdapter, parseClaudeLimits, parseClaudeUsage } from '../core/agents/claude';
import { CodexAdapter, parseCodexModels, parseCodexRateLimits } from '../core/agents/codex';
import { GeminiAdapter, agyError, outsideDirs, parseAgyModels } from '../core/agents/gemini';
import { resolveLocale, setLocale, t } from '../i18n';
import { discussionTier, handoffMentions, parseMentions, teamBrief } from '../core/orchestrator';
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

type CodexStep =
  | { ask: object; bad?: 'thread' | 'turn' | 'call' | 'args' | 'tool' | 'ack'; duplicate?: boolean; early?: boolean; disconnect?: boolean }
  | { collide: true }
  | { say: string }
  | { tool: string; exit?: number }
  | { usage: [number, number, number] }
  | { retry: string }
  | { waitInterrupt: true }
  | { hang: true }
  | { hold: string }
  | { exit: number; quiet?: boolean }
  | { done: true };

/**
 * A stand-in for `codex app-server`: plays the script whose key the prompt contains on each turn/start (several
 * threads at once, as tabs share one server), knows `threads` (made earlier, e.g. by `codex exec`) with their token
 * totals, refuses to resume the threads in `refuse` with the given message, and logs every message it receives, with
 * its pid at start. A `hang` step never ends, interrupted or not.
 */
function fakeCodex(o: {
  scripts: Record<string, CodexStep[]>;
  threads?: Record<string, [number, number, number]>;
  refuse?: Record<string, string>;
  delay?: Record<string, number>;
}): {
  bin: string;
  dir: string;
  log: () => any[];
} {
  const dir = mkdtempSync(join(tmpdir(), 'harness-codex-'));
  const bin = join(dir, 'cli');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const o = ${JSON.stringify({ ...o, dir })};
const log = (x) => fs.appendFileSync(path.join(o.dir, 'log.jsonl'), JSON.stringify(x) + '\\n');
if (process.argv[2] === '--version') { console.log('codex-cli 0.0.0'); process.exit(0); }
log({ start: process.argv.slice(2), pid: process.pid });
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const counter = (name) => { const f = path.join(o.dir, name); const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) + 1 : 1; fs.writeFileSync(f, String(n)); return n; };
const tokens = ([i, c, x]) => ({ inputTokens: i, cachedInputTokens: c, outputTokens: x });
const interrupted = new Set(), waiters = [];
const tools = new Map();
async function ask(threadId, turnId, id, s, send) {
  const [server, url] = tools.get(threadId);
  if (s.early) {
    for (const method of ['initialize', 'tools/list']) {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method, id: 1, params: { protocolVersion: '2025-06-18' } }) });
      const { result } = await r.json();
      log({ advertised: result.instructions ?? result.tools[0].description });
    }
  }
  const item = { type: 'mcpToolCall', server, tool: 'ask_user', arguments: s.ask, id };
  const thread = s.bad === 'thread' ? 'other' : threadId;
  const meta = { threadId: thread, callId: s.bad === 'call' ? 'unknown' : id,
    'x-codex-turn-metadata': { thread_id: thread, turn_id: s.bad === 'turn' ? 'other' : turnId } };
  const call = async () => {
    const params = { name: s.bad === 'tool' ? 'edit' : 'ask_user', _meta: meta, arguments: s.bad === 'args' ? {} : s.ask };
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 2, params }) });
    return r.json();
  };
  const first = s.early ? call() : undefined;
  if (first) await sleep(40);
  send('item/started', { item });
  if (s.duplicate) send('item/started', { item });
  let reply;
  try { reply = await (first || call()); } catch { return; }
  log({ received: id, threadId, reply });
  if (s.disconnect) process.exit(3);
  const result = s.bad === 'ack' ? { content: [{ type: 'text', text: 'different' }] } : reply.result;
  const status = reply.error || result.isError ? 'failed' : 'completed';
  const completed = { item: { ...item, status, result } };
  await sleep(35);
  send('item/completed', completed);
  if (s.duplicate) {
    send('item/completed', completed);
    send('item/started', { item });
    log({ duplicate: (await call()).result?.isError });
  }
}
const wake = () => waiters.splice(0).forEach((f) => f());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const later = (method, f) => setTimeout(f, (o.delay || {})[method] || 0);
async function play(threadId, turnId, steps) {
  const send = (method, params) => out({ method, params: { threadId, turnId, ...params } });
  send('turn/started', { turn: { id: turnId, status: 'inProgress' } });
  let k = 0;
  for (const s of steps) {
    const id = turnId + '-' + ++k;
    if (s.ask) await ask(threadId, turnId, id, s, send);
    else if (s.say) {
      send('item/agentMessage/delta', { itemId: id, delta: s.say.slice(0, 3) });
      send('item/agentMessage/delta', { itemId: id, delta: s.say.slice(3) });
      send('item/completed', { item: { type: 'agentMessage', id, text: s.say } });
    } else if (s.tool) {
      send('item/started', { item: { type: 'commandExecution', id, command: s.tool, status: 'inProgress' } });
      send('item/completed', { item: { type: 'commandExecution', id, command: s.tool, exitCode: s.exit ?? 0, status: s.exit ? 'failed' : 'completed' } });
    } else if (s.usage) send('thread/tokenUsage/updated', { tokenUsage: { total: tokens(s.usage), last: tokens(s.usage) } });
    else if (s.retry) send('error', { error: { message: s.retry }, willRetry: true });
    else if (s.waitInterrupt) {
      while (!interrupted.has(turnId)) await new Promise((r) => waiters.push(r));
      return send('turn/completed', { turn: { id: turnId, status: 'interrupted', error: null } });
    } else if (s.hang) return new Promise(() => {});
    else if (s.hold) { while (!fs.existsSync(s.hold)) await sleep(20); }
    else if (s.exit !== undefined) return process.stderr.write(s.quiet ? '' : 'fake server crashed\\n', () => process.exit(s.exit));
    else if (s.done) return send('turn/completed', { turn: { id: turnId, status: 'completed', error: null } });
    await sleep(5);
  }
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  log(m);
  if (!m.method) return;
  const p = m.params || {};
  const registration = (id) => {
    const entry = Object.entries(p.config || {}).find(([k]) => k.startsWith('mcp_servers.harness_'));
    if (entry) tools.set(id, [entry[0].split('.')[1], entry[1].url]);
    return id;
  };
  if (m.method === 'initialize') return out({ id: m.id, result: { userAgent: 'fake' } });
  if (m.method === 'thread/start') return later(m.method, () => out({ id: m.id, result: { thread: { id: registration('T' + counter('threads')) } } }));
  if (m.method === 'thread/resume') {
    registration(p.threadId);
    const old = (o.threads || {})[p.threadId];
    if ((o.refuse || {})[p.threadId]) return out({ id: m.id, error: { code: -32603, message: o.refuse[p.threadId] } });
    if (!old) return out({ id: m.id, error: { code: -32600, message: 'no rollout found for thread id ' + p.threadId } });
    out({ id: m.id, result: { thread: { id: p.threadId } } });
    return out({ method: 'thread/tokenUsage/updated', params: { threadId: p.threadId, turnId: 'old', tokenUsage: { total: tokens(old), last: tokens(old) } } });
  }
  if (m.method === 'turn/start') {
    const turnId = 'U' + counter('turns');
    const text = p.input[0].text;
    log({ turn: turnId, threadId: p.threadId, text });
    const steps = o.scripts[Object.keys(o.scripts).find((key) => text.split('[Harness]')[0].includes(key))];
    if (steps?.[0]?.collide) {
      for (const method of ['item/tool/requestUserInput', 'item/fileChange/requestApproval', 'item/commandExecution/requestApproval', 'item/tool/call']) {
        out({ id: m.id, method, params: { threadId: p.threadId, turnId, questions: [{ id: 'wrong' }] } });
      }
    }
    return later(m.method, () => {
      out({ id: m.id, result: { turn: { id: turnId, status: 'inProgress' } } });
      play(p.threadId, turnId, steps);
    });
  }
  if (m.method === 'turn/interrupt') { interrupted.add(p.turnId); wake(); return out({ id: m.id, result: {} }); }
  if (m.id !== undefined) out({ id: m.id, error: { code: -32601, message: 'unknown' } });
}).on('close', () => process.exit(0));
`,
  );
  chmodSync(bin, 0o755);
  const log = () => (existsSync(join(dir, 'log.jsonl')) ? readFileSync(join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { bin, dir, log };
}

/** Whether the process is still there. */
const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function eventually(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(check(), what);
}

const streamedText = (events: AgentEvent[]) => events.flatMap((e) => (e.kind === 'text' ? [e.delta] : [])).join('');

test('codex app server: a turn streams text and tools; each turn sets its permissions; an exec thread resumes', async () => {
  const fake = fakeCodex({
    scripts: {
      first: [{ say: 'Hello there.' }, { tool: 'ls' }, { usage: [100, 20, 10] }, { done: true }],
      again: [{ say: 'Again.' }, { usage: [1300, 1020, 15] }, { done: true }],
      json: [{ say: '{"ok":true}' }, { done: true }],
    },
    // A thread an older Harness made with `codex exec`; resuming reports its running totals first.
    threads: { 'EXEC-OLD': [1000, 1000, 5] },
  });
  const codex = new CodexAdapter(() => fake.bin);
  const cwd = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const signal = new AbortController().signal;
  const events: AgentEvent[] = [];
  const first = await codex.run({ prompt: 'first', cwd, autonomy: 'auto', model: 'gpt-x', effort: 'low', systemPrompt: 'BRIEF' }, (e) => events.push(e), signal);
  assert.ok(first.ok, first.error);
  assert.equal(first.text, 'Hello there.');
  assert.deepEqual(events[0], { kind: 'session', id: 'T1' }, 'the thread is known before the turn starts');
  assert.equal(streamedText(events), 'Hello there.', 'deltas once; the completed message adds nothing');
  assert.ok(events.some((e) => e.kind === 'tool' && e.name === 'Shell' && e.detail === 'ls'));
  assert.ok(events.some((e) => e.kind === 'tool_done' && e.ok));
  assert.deepEqual(first.usage, { input: 100, output: 10, cached: 20 });
  const find = (method: string, from = 0) => fake.log().slice(from).find((m) => m.method === method)?.params;
  assert.deepEqual([find('thread/start').sandbox, find('thread/start').approvalPolicy, find('thread/start').cwd, find('thread/start').model], ['workspace-write', 'never', cwd, 'gpt-x']);
  let turn = find('turn/start');
  assert.deepEqual(turn.sandboxPolicy, { type: 'workspaceWrite', writableRoots: [], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false });
  assert.deepEqual([turn.approvalPolicy, turn.model, turn.effort, turn.cwd], ['never', 'gpt-x', 'low', cwd]);
  assert.match(turn.input[0].text, /^BRIEF\n\n---\n\nfirst$/);

  const mark = fake.log().length;
  const again = await codex.run({ prompt: 'again', cwd, autonomy: 'readonly', sessionId: 'EXEC-OLD', systemPrompt: 'BRIEF' }, () => {}, signal);
  assert.ok(again.ok, again.error);
  assert.equal(again.sessionId, 'EXEC-OLD');
  assert.deepEqual(again.usage, { input: 300, output: 10, cached: 20 }, 'only what this turn added to the thread');
  assert.equal(find('thread/start', mark), undefined);
  assert.deepEqual([find('thread/resume', mark).threadId, find('thread/resume', mark).sandbox, find('thread/resume', mark).approvalPolicy], ['EXEC-OLD', 'read-only', 'never']);
  turn = find('turn/start', mark);
  assert.deepEqual(turn.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.equal(turn.input[0].text, 'again', 'a resumed thread has the brief already');

  const json = await codex.run({ prompt: 'json', cwd, autonomy: 'full', sessionId: 'EXEC-OLD', jsonSchema: { type: 'object' } }, () => {}, signal);
  assert.deepEqual(json.structured, { ok: true });
  turn = fake.log().filter((m) => m.method === 'turn/start').at(-1).params;
  assert.deepEqual([turn.sandboxPolicy, turn.outputSchema], [{ type: 'dangerFullAccess' }, { type: 'object' }]);
  const pids = fake.log().flatMap((m) => (m.pid ? [m.pid] : []));
  assert.equal(pids.length, 3, 'one server per run when runs take turns');
  await eventually(() => !pids.some(running), 'no app server is left running');
});

test('codex app server: two tabs share one server; stopping A interrupts only its turn and B finishes', async () => {
  const hold = join(mkdtempSync(join(tmpdir(), 'harness-hold-')), 'release-b');
  const fake = fakeCodex({
    scripts: {
      A: [{ say: 'A working.' }, { usage: [50, 0, 5] }, { waitInterrupt: true }],
      B: [{ say: 'B part one.' }, { usage: [70, 0, 7] }, { hold }, { say: 'B done.' }, { usage: [90, 0, 9] }, { done: true }],
    },
  });
  const codex = new CodexAdapter(() => fake.bin);
  const cwd = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const stopA = new AbortController();
  const [a, b]: AgentEvent[][] = [[], []];
  const runA = codex.run({ prompt: 'A', cwd, autonomy: 'auto' }, (e) => a.push(e), stopA.signal);
  let bDone = false;
  const runB = codex.run({ prompt: 'B', cwd, autonomy: 'auto' }, (e) => b.push(e), new AbortController().signal).finally(() => (bDone = true));
  await eventually(() => streamedText(a) === 'A working.' && streamedText(b) === 'B part one.', 'both tabs are working');
  stopA.abort();
  const outA = await runA;
  assert.equal(outA.ok, false);
  assert.equal(outA.error, t().cli.stopped);
  assert.equal(outA.text, 'A working.');
  assert.deepEqual(outA.usage, { input: 50, output: 5, cached: 0 });
  const turnA = fake.log().find((m) => m.text === 'A');
  assert.equal(turnA.threadId, (a.find((e) => e.kind === 'session') as { id: string }).id);
  assert.deepEqual(
    fake.log().flatMap((m) => (m.method === 'turn/interrupt' ? [m.params] : [])),
    [{ threadId: turnA.threadId, turnId: turnA.turn }],
    "one interrupt, for A's own turn",
  );
  assert.equal(bDone, false, 'B still works');
  writeFileSync(hold, '');
  const outB = await runB;
  assert.ok(outB.ok, outB.error);
  assert.equal(outB.text, 'B part one.\n\nB done.');
  assert.deepEqual(outB.usage, { input: 90, output: 9, cached: 0 }, "B's usage is its own thread's");
  const pids = fake.log().flatMap((m) => (m.pid ? [m.pid] : []));
  assert.equal(pids.length, 1, 'one server for both tabs');
  await eventually(() => !running(pids[0]), 'the server ends with the last run');
});

test('codex app server: a reconnect is not a failure; a server lost mid-turn fails the turn once and keeps the thread', async () => {
  const fake = fakeCodex({
    scripts: {
      flaky: [{ retry: 'Reconnecting... 1/5' }, { say: 'Recovered.' }, { done: true }],
      crash: [{ say: 'Half' }, { exit: 3 }],
      quiet: [{ retry: 'Reconnecting... 2/5 (stream disconnected)' }, { exit: 1, quiet: true }],
    },
    refuse: { LOCKED: 'failed to load rollout: database is locked' },
  });
  const codex = new CodexAdapter(() => fake.bin);
  const cwd = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const signal = new AbortController().signal;
  const flaky = await codex.run({ prompt: 'flaky', cwd, autonomy: 'auto' }, () => {}, signal);
  assert.ok(flaky.ok, flaky.error);
  assert.equal(flaky.text, 'Recovered.');
  const crash = await codex.run({ prompt: 'crash', cwd, autonomy: 'auto' }, () => {}, signal);
  assert.equal(crash.ok, false);
  assert.equal(crash.text, 'Half');
  assert.match(crash.error ?? '', /fake server crashed/);
  assert.ok(crash.sessionId);
  assert.equal(crash.sessionLost, false, 'the thread is still there to resume');
  assert.equal(fake.log().filter((m) => m.method === 'turn/start' && m.params.input[0].text === 'crash').length, 1, 'not run again');
  const quiet = await codex.run({ prompt: 'quiet', cwd, autonomy: 'auto' }, () => {}, signal);
  assert.equal(quiet.error, 'Reconnecting... 2/5 (stream disconnected)', 'with nothing on stderr, the last retry says what happened');
  const gone = await codex.run({ prompt: 'flaky', cwd, autonomy: 'auto', sessionId: 'GONE' }, () => {}, signal);
  assert.equal(gone.ok, false);
  assert.equal(gone.sessionLost, true, 'no such thread: the orchestrator starts a new one');
  assert.match(gone.error ?? '', /no rollout found/);
  const starts = fake.log().filter((m) => m.method === 'thread/start').length;
  const locked = await codex.run({ prompt: 'flaky', cwd, autonomy: 'auto', sessionId: 'LOCKED' }, () => {}, signal);
  assert.equal(locked.ok, false);
  assert.equal(locked.sessionLost, false, 'a thread it could not open now is still the one to resume');
  assert.equal(locked.sessionId, 'LOCKED');
  assert.match(locked.error ?? '', /database is locked/);
  assert.equal(fake.log().filter((m) => m.method === 'thread/start').length, starts, 'no new thread');
});

test('codex app server: a stop the server never confirms keeps the run until the server ends, after the other tab finishes', async () => {
  const hold = join(mkdtempSync(join(tmpdir(), 'harness-hold-')), 'release-b');
  const fake = fakeCodex({
    scripts: { A: [{ say: 'A working.' }, { hang: true }], B: [{ say: 'B part one.' }, { hold }, { say: 'B done.' }, { done: true }] },
  });
  const codex = new CodexAdapter(() => fake.bin);
  const cwd = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const stopA = new AbortController();
  const [a, b]: AgentEvent[][] = [[], []];
  let aDone = false;
  const runA = codex.run({ prompt: 'A', cwd, autonomy: 'auto' }, (e) => a.push(e), stopA.signal).finally(() => (aDone = true));
  const runB = codex.run({ prompt: 'B', cwd, autonomy: 'auto' }, (e) => b.push(e), new AbortController().signal);
  await eventually(() => streamedText(a) === 'A working.' && streamedText(b) === 'B part one.', 'both tabs are working');
  const [pid] = fake.log().flatMap((m) => (m.pid ? [m.pid] : []));
  stopA.abort();
  await new Promise((r) => setTimeout(r, 6000));
  assert.equal(aDone, false, 'A is not shown stopped while its turn may still work');
  assert.ok(running(pid), "B's turn keeps the server");
  writeFileSync(hold, '');
  const outB = await runB;
  assert.ok(outB.ok, outB.error);
  assert.equal(outB.text, 'B part one.\n\nB done.');
  const outA = await runA;
  assert.equal(outA.error, t().cli.stopped);
  assert.equal(outA.sessionLost, false);
  await eventually(() => !running(pid), "ending the server ends A's turn");
  assert.equal(fake.log().filter((m) => m.method === 'turn/interrupt').length, 1);

  // A turn/start that never answers: the turn has no ID to interrupt, and the run ends when the server does.
  const stuck = fakeCodex({ scripts: { slow: [{ say: 'Started.' }, { done: true }] }, delay: { 'turn/start': 600_000 } });
  const alone = new AbortController();
  const run = new CodexAdapter(() => stuck.bin).run({ prompt: 'slow', cwd, autonomy: 'auto' }, () => {}, alone.signal);
  await eventually(() => stuck.log().some((m) => m.method === 'turn/start'), 'the turn is being started');
  const [stuckPid] = stuck.log().flatMap((m) => (m.pid ? [m.pid] : []));
  alone.abort();
  assert.equal((await run).error, t().cli.stopped);
  await eventually(() => !running(stuckPid), 'the server is ended');
});

test('codex app server: a stop before the turn has an ID starts no turn, or interrupts it once the ID comes', async () => {
  const fake = fakeCodex({ scripts: { slow: [{ say: 'Started.' }, { waitInterrupt: true }] }, delay: { 'thread/start': 300, 'turn/start': 300 } });
  const codex = new CodexAdapter(() => fake.bin);
  const cwd = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const early = new AbortController();
  const first = codex.run({ prompt: 'slow', cwd, autonomy: 'auto' }, () => {}, early.signal);
  await eventually(() => fake.log().some((m) => m.method === 'thread/start'), 'the thread is being started');
  early.abort();
  assert.equal((await first).error, t().cli.stopped);
  assert.equal(fake.log().filter((m) => m.method === 'turn/start').length, 0, 'no turn after the stop');

  const late = new AbortController();
  const second = codex.run({ prompt: 'slow', cwd, autonomy: 'auto' }, () => {}, late.signal);
  await eventually(() => fake.log().some((m) => m.method === 'turn/start'), 'the turn is being started');
  late.abort();
  assert.equal((await second).error, t().cli.stopped);
  const turn = fake.log().find((m) => m.text === 'slow');
  assert.deepEqual(
    fake.log().flatMap((m) => (m.method === 'turn/interrupt' ? [m.params] : [])),
    [{ threadId: turn.threadId, turnId: turn.turn }],
  );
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

test('P01S15C02: answer B before A on the same server, with matching MCP ids and different wire values', async (ctx) => {
  const choices = { questions: [
    { id: 'suite', question: 'Which?', options: [{ label: 'Short', value: 'unit', description: 'Fast' }, { label: 'Full' }], allowOther: false },
    { id: 'attach', question: 'Attach?', options: [{ label: 'Logs' }, { label: 'Trace' }], multiSelect: true },
  ] };
  const fake = fakeCodex({
    threads: { OLD: [0, 0, 0] },
    scripts: {
      A: [{ collide: true }, { ask: choices, early: true }, { ask: { questions: [{ id: 'next', question: 'Anything else?' }] } }, { done: true }],
      B: [{ ask: choices, duplicate: true }, { say: 'B done' }, { done: true }],
    },
  });
  const codex = new CodexAdapter(() => fake.bin);
  ctx.after(() => codex.dispose());
  const registry = new Questions(() => {});
  const start = (prompt: string, sessionId?: string) => {
    const owner: ChatMessage = { id: prompt, role: 'agent', status: 'streaming', createdAt: 1, parts: [] };
    const signal = new AbortController().signal;
    const run = codex.run({ prompt, cwd: fake.dir, sessionId, autonomy: 'readonly', askUser: registry.forRun(owner, signal) }, () => {}, signal);
    return { owner, run };
  };
  const a = start('A', 'OLD'), b = start('B');
  await eventually(() => !!a.owner.questions && !!b.owner.questions, 'both forms');
  const qa = a.owner.questions![0], qb = b.owner.questions![0];
  assert.notEqual(qa.id, qb.id);
  assert.equal(qb.questions[0].options[0].description, 'Fast');
  registry.answer(qb.id, { answers: { 0: { options: [], text: 'not allowed' }, 1: { options: ['0'] } } });
  assert.equal(qb.invalid, '0');
  const answer = (index: string) => ({ answers: { 0: { options: [index] }, 1: { options: ['1', '0'], text: 'Notes' } } });
  registry.answer(qb.id, answer('0'));
  assert.equal(qb.status, 'sending');
  registry.answer(qb.id, { cancel: true });
  await eventually(() => fake.log().some((m) => m.duplicate === true) || b.owner.questions!.length > 1, 'duplicate reply');
  assert.equal(b.owner.questions!.length, 1, 'a repeated item never opens a second form');
  assert.equal((await b.run).text, 'B done');
  assert.equal(qb.status, 'answered');
  assert.equal(qa.status, 'waiting');
  registry.answer(qa.id, answer('1'));
  await eventually(() => a.owner.questions?.length === 2, 'second form');
  registry.answer(a.owner.questions![1].id, { cancel: true });
  assert.equal((await a.run).sessionId, 'OLD');
  assert.deepEqual(a.owner.questions!.map((q) => q.status), ['answered', 'cancelled']);
  const log = fake.log();
  const turns = log.filter((m) => m.method === 'turn/start');
  assert.equal(turns.length, 2);
  assert.equal(log.filter((m) => m.start).length, 1);
  assert.equal(log.filter((m) => m.method === 'thread/start').length, 1);
  for (const m of turns) {
    assert.equal(m.params.approvalPolicy, 'never');
    assert.equal(m.params.sandboxPolicy.type, 'readOnly');
    assert.equal(m.params.collaborationMode, undefined);
  }
  const notices = log.filter((m) => m.advertised).map((m) => m.advertised);
  assert.equal(notices.length, 2);
  for (const hint of [...notices, ...turns.map((m) => m.params.input[0].text)]) {
    assert.match(hint, /ask_user.*not request_user_input_async/);
    assert.match(hint, /wait on the same cell until/);
  }
  const replies = log.filter((m) => m.received);
  assert.deepEqual(replies.map((m) => [m.threadId, m.reply.id, JSON.parse(m.reply.result.content[0].text)]), [
    ['T1', 2, { status: 'answered', answers: { suite: ['unit'], attach: ['Trace', 'Logs', 'Notes'] } }],
    ['OLD', 2, { status: 'answered', answers: { suite: ['Full'], attach: ['Trace', 'Logs', 'Notes'] } }],
    ['OLD', 2, { status: 'cancelled' }],
  ]);
  const sameId = log.filter((m) => m.id === turns.find((v) => v.params.threadId === 'OLD').id && !m.method);
  assert.deepEqual(sameId.map((m) => m.result?.decision ?? m.error.code), [-32601, 'decline', 'decline', -32601]);
});

test('P01S15C02: stop only the waiting page, reject legacy cards after loss, require a matching receipt', async (ctx) => {
  const ask = { questions: [{ id: 'code', question: 'Build?' }] };
  const fake = fakeCodex({ threads: { OLD: [0, 0, 0] }, scripts: {
    one: [{ ask }, { done: true }], two: [{ ask }, { waitInterrupt: true }],
    loss: [{ ask, disconnect: true }], mismatch: [{ ask, bad: 'ack' }, { done: true }],
  } });
  const codex = new CodexAdapter(() => fake.bin);
  ctx.after(() => codex.dispose());
  const registry = new Questions(() => {});
  const start = (prompt: string, sessionId?: string) => {
    const owner: ChatMessage = { id: prompt, role: 'agent', status: 'streaming', createdAt: 1, parts: [] };
    const ac = new AbortController();
    const run = codex.run({ prompt, sessionId, cwd: fake.dir, autonomy: 'auto', askUser: registry.forRun(owner, ac.signal) }, () => {}, ac.signal);
    return { owner, ac, run, card: () => owner.questions![0] };
  };
  const one = start('one'), two = start('two');
  await eventually(() => !!one.owner.questions && !!two.owner.questions, 'waiting');
  registry.answer(one.card().id, { cancel: true });
  two.ac.abort();
  assert.equal((await two.run).ok, false);
  assert.equal((await one.run).ok, true);
  assert.equal(one.card().status, 'cancelled');
  assert.equal(two.card().status, 'interrupted');
  const loss = start('loss', 'OLD');
  await eventually(() => !!loss.owner.questions, 'lost');
  registry.answer(loss.card().id, { answers: { 0: { options: [], text: 'unsaved' } } });
  const lost = await loss.run;
  assert.equal(lost.ok, false);
  assert.equal(lost.sessionLost, false);
  assert.equal(loss.card().status, 'interrupted');
  assert.ok(!JSON.stringify([loss.owner, lost]).includes('unsaved'));
  const next = start('mismatch', 'OLD');
  await eventually(() => !!next.owner.questions, 'new process');
  registry.answer(loss.card().id, { cancel: true });
  assert.equal(next.card().status, 'waiting');
  registry.answer(next.card().id, { cancel: true });
  await next.run;
  assert.equal(next.card().status, 'interrupted');
  const log = fake.log();
  assert.equal(log.filter((m) => m.start).length, 3);
  assert.equal(log.filter((m) => m.received).length, 3);
  assert.equal(log.filter((m) => m.method === 'turn/start').length, 4);
  assert.equal(log.filter((m) => m.method === 'turn/interrupt').length, 1);
});

test('P01S15C02: reject secret and misdirected requests, keep plain text and one-shot calls outside the card protocol', async (ctx) => {
  const q = { id: 'choice', question: 'Which?' };
  const ask = { questions: [q] };
  const mixed = { questions: [q, { id: 'private', question: 'Passphrase?', isSecret: true }] };
  const fake = fakeCodex({ scripts: {
    simple: [{ say: 'A question?' }, { done: true }],
    invalid: [{ ask: mixed }, { ask, bad: 'args' }, { ask, bad: 'tool' }, { ask: { questions: [q, q] } }, { done: true }],
    gone: [{ ask: mixed, disconnect: true }],
    ...Object.fromEntries((['thread', 'turn', 'call'] as const).map((bad) => [bad, [{ ask, bad }, { done: true }]])),
  } });
  const records: unknown[] = [];
  const codex = new CodexAdapter(() => fake.bin, {
    info: (s) => records.push(s), error: (s) => records.push(s),
  });
  ctx.after(() => codex.dispose());
  const owner: ChatMessage = { id: 'owner', role: 'agent', status: 'streaming', createdAt: 1, parts: [] };
  const canary = 'NEVER-ENTER-A-SECRET-648';
  const registry = new Questions(() => {
    records.push(JSON.stringify(owner));
    // Act like an eager client. A mixed form must never reach the user in the first place.
    for (const card of owner.questions ?? []) if (card.status === 'waiting') {
      registry.answer(card.id, { answers: Object.fromEntries(card.questions.map((q) => [q.id, { options: [], text: canary }])) });
    }
  });
  const run = async (prompt: string, extra = {}) => {
    const signal = new AbortController().signal;
    const outcome = await codex.run({ prompt, cwd: fake.dir, autonomy: 'readonly', askUser: registry.forRun(owner, signal), ...extra },
      (e) => records.push(e), signal);
    records.push(outcome);
    return outcome;
  };
  assert.equal((await run('simple')).text, 'A question?');
  await run('simple', { ephemeral: true });
  await run('simple', { jsonSchema: {} });
  await run('simple', { askUser: undefined });
  const calls = fake.log().filter((r) => r.method === 'thread/start');
  assert.ok(calls[0].params.config);
  assert.deepEqual(calls.slice(1).map((r) => r.params.config), [undefined, undefined, undefined]);
  const inputs = fake.log().filter((r) => r.method === 'turn/start').map((m) => m.params.input[0].text);
  assert.match(inputs[0], /ask_user/);
  assert.deepEqual(inputs.slice(1), ['simple', 'simple', 'simple']);
  for (const bad of ['thread', 'turn', 'call']) assert.equal((await run(bad)).ok, true);
  for (const prompt of ['invalid', 'gone']) {
    assert.equal((await run(prompt)).ok, prompt === 'invalid');
    // The conversation store persists the message as JSON. Neither path may create a field to fill.
    const file = join(fake.dir, prompt + '.json');
    writeFileSync(file, JSON.stringify(owner));
    const stored = readFileSync(file, 'utf8');
    assert.equal(JSON.parse(stored).questions, undefined);
    assert.ok(!stored.includes(canary));
  }
  assert.equal(owner.questions, undefined);
  assert.ok(records.some((e: any) => e.delta === t().question.codexInvalid));
  assert.ok(records.some((e: any) => e.delta === t().question.codexConfidential));
  const log = fake.log();
  const replies = log.filter((m) => m.received);
  assert.equal(replies.length, 8);
  assert.match(replies[3].reply.result.content[0].text, /Confidential/);
  assert.match(replies[6].reply.result.content[0].text, /Correct the form/);
  assert.ok(replies.every((m) => m.reply.result?.isError || m.reply.error?.code === -32601));
  assert.ok(!JSON.stringify([records, owner, log]).includes(canary));
  assert.equal(log.filter((m) => m.method === 'turn/start').length, 9);
});
