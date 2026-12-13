import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { DETECTORS, findCliFiles, isWorkspaceFile, listCliEntries, probeCli } from '../core/cliDetectors';
import { fakeCli, fakeCliSeq, fakeReplyCli } from './helpers';
import { CodexQuestions } from '../core/agents/codexQuestions';
import { ClaudeAdapter, parseClaudeLimits, parseClaudeUsage } from '../core/agents/claude';
import { CodexAdapter, parseCodexModels, parseCodexRateLimits } from '../core/agents/codex';
import { GeminiAdapter, agyError, outsideDirs, parseAgyModels } from '../core/agents/gemini';
import { OpenCodeTimers, openCodeForm, OpenCodeMembers } from '../core/agents/opencodeQuestions';
import { OpenCodeAdapter, type OpenCodeMember } from '../core/agents/opencode';
import { resolveLocale, setLocale, t } from '../i18n';
import { Orchestrator, discussionTier, handoffMentions, mergeBackground, mentionTaken, parseMentions, teamBrief } from '../core/orchestrator';
import { parsePlan, parseStatus, stripPlanBlock } from '../core/plan';
import { exhaustedUntil, quotaError } from '../core/quota';
import { manualMembers, registerMembers } from '../core/roster';
import { Router, effectiveUsage, heuristicAssessment, isSmallTalk, quotaPenalty, shiftTier, type RouteContext, type RouterConfig } from '../core/router';
import { appendDraft, menuLeft } from '../webview/util';
import { AGENT_IDS, AGENT_LABELS, type Prefs, messageText, stopWork, type AgentAdapter, type AgentEvent, type AgentId, type AgentLimits, type Autonomy, type ChatMessage, type RunInbox, type RunRequest, type ToolPart } from '../core/types';
import { ChatSession } from '../host/session';
import { prompts } from '../core/prompts';
import { MemberQuestions } from '../core/memberQuestions';
import { ClaudeQuestions } from '../core/agents/claudeQuestions';
import { acceptsQuestions, interruptQuestions, Questions } from '../core/questions';
import { waitingForUser, type QuestionReply } from '../core/types';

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
    { id: 'localqwen', kind: 'taken', index: 1 },
    { id: 'agy', kind: 'taken', index: 2 },
    { id: 'ceo', kind: 'taken', index: 3 },
    { id: 'oc1', kind: 'label', index: 4 },
    { id: 'oc2', kind: 'label', index: 5 },
    { id: 'local qwen', kind: 'id', index: 6 },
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

test('opencode adapter: replays recorded runs, limits every agent, checks the session first, stops on time (P01S10C02)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-opencode-'));
  const work = join(dir, 'work');
  const home = join(dir, 'home');
  mkdirSync(work);
  mkdirSync(join(home, 'agents'), { recursive: true });
  writeFileSync(join(home, 'opencode.json'), '{}');
  const fixture = (name: string) => readFileSync(join(__dirname, `../src/test/fixtures/opencode-${name}.jsonl`), 'utf8').trim().split(/\r?\n/);
  const recorded = { ping: fixture('ping'), thinking: fixture('thinking'), tool: fixture('tool') };
  const agents = [
    { id: 'build', mode: 'primary', hidden: false },
    { id: 'maid', mode: 'primary', hidden: false },
    { id: 'explore', mode: 'subagent', hidden: false },
    { id: 'title', mode: 'primary', hidden: true },
  ];
  // Stands in for every subcommand Harness calls; it reads stdin to the end first, so a run whose stdin stays open hangs.
  const bin = join(dir, 'cli');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = ${JSON.stringify(dir)};
const recorded = ${JSON.stringify(recorded)};
const args = process.argv.slice(2);
let stdin = '';
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  const env = {};
  for (const k of ['OPENCODE_CONFIG_CONTENT', 'OPENCODE_CONFIG_DIR', 'OPENCODE_DISABLE_PROJECT_CONFIG']) if (process.env[k] !== undefined) env[k] = process.env[k];
  fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ args, stdin, env }) + '\\n');
  const mode = fs.readFileSync(path.join(dir, 'mode'), 'utf8');
  if (args[0] === '--version') return console.log('2.4.5');
  if (args[0] === 'models') return console.log('lmstudio/qwen\\nopencode/big-free');
  if (args[0] === 'debug') {
    if (mode === 'noagents') return console.error('Plugin not found: local-format-hook'), process.exit(1);
    if (mode === 'emptyagents') return console.log('[]');
    if (mode === 'noid') return console.log('[{"mode":"primary"}]');
    const list = () => console.log(JSON.stringify(${JSON.stringify(agents)}));
    return mode === 'slowagents' ? setTimeout(list, 3000) : list();
  }
  if (args[0] === 'session') {
    if (args[2] === 'ses_gone') return console.error('Session not found: ses_gone'), process.exit(1);
    const session = () => console.log(JSON.stringify({ info: {}, messages: [{ type: 'user' }, { type: 'assistant', model: { providerID: 'lmstudio', id: 'qwen' } }] }));
    return mode === 'slowexport' ? setTimeout(session, 3000) : session();
  }
  if (mode === 'hang') return console.log(recorded.ping[0]), setInterval(() => {}, 1000);
  if (mode === 'touch') fs.appendFileSync(path.join(process.env.OPENCODE_CONFIG_DIR, 'opencode.json'), ' ');
  console.log((recorded[mode] ?? recorded.ping).join('\\n'));
});
`,
  );
  chmodSync(bin, 0o755);
  if (process.platform === 'win32') writeFileSync(`${bin}.cmd`, '@node "%~dp0cli" %*\r\n');
  const member: OpenCodeMember = { path: bin, home };
  const oc = new OpenCodeAdapter('qwen', () => member);
  const mode = (m: string) => writeFileSync(join(dir, 'mode'), m);
  const go = async (req: Partial<RunRequest>) => {
    writeFileSync(join(dir, 'calls.jsonl'), '');
    const events: AgentEvent[] = [];
    const out = await oc.run({ prompt: 'do it', cwd: work, autonomy: 'auto', ...req }, (e) => events.push(e), new AbortController().signal);
    const calls = readFileSync(join(dir, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { out, events, calls, steps: calls.map((c) => c.args.slice(0, 2).join(' ')) };
  };
  const rules = (call: any) => JSON.parse(call.env.OPENCODE_CONFIG_CONTENT);
  const lines = (call: any): string[] => rules(call).permissions.map((r: any) => `${r.effect} ${r.action} ${r.resource}`);

  mode('tool');
  const status = await oc.detect();
  assert.ok(status.installed && status.version === '2.4.5', status.error);
  assert.deepEqual(await oc.listModels(), ['lmstudio/qwen', 'opencode/big-free']);
  assert.deepEqual(await oc.listAgents(), ['build', 'maid'], 'the primary agents a permission can run as');
  const limits = await oc.readLimits();
  assert.ok(limits.fiveHour === null && limits.weekly === null, 'no quota');

  // Edits, a new session, no agent picked: the CLI's default agent, with the limits written into every agent.
  let r = await go({ systemPrompt: 'BRIEF' });
  assert.ok(r.out.ok, r.out.error);
  assert.equal(r.out.text, 'Done: hello.txt now holds HARNESS-HELLO.');
  assert.equal(r.out.usage?.output, 120, 'output adds up over both steps (67 + 53)');
  assert.equal(r.out.sessionId, 'ses_db0fd3dc6ffeNL8Hx29wBg6oDF');
  assert.ok(r.events.some((e) => e.kind === 'tool' && e.name === 'Write' && /hello\.txt/.test(e.detail ?? '')));
  assert.ok(r.events.some((e) => e.kind === 'tool_done' && e.ok));
  assert.deepEqual(r.events.find((e) => e.kind === 'model'), { kind: 'model', model: 'lmstudio/qwen' }, 'the model it ran, from the session');
  assert.deepEqual(r.steps, ['debug agents', 'run --format', 'session export']);
  let run = r.calls[1];
  assert.deepEqual(run.args, ['run', '--format', 'json', '--standalone']);
  assert.equal(run.stdin, 'BRIEF\n\n---\n\ndo it', 'a new session gets the brief first');
  assert.equal(run.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
  assert.equal(run.env.OPENCODE_CONFIG_DIR, home);
  for (const a of agents) assert.deepEqual(rules(run).agents[a.id].permissions, rules(run).permissions, `${a.id} gets the rules too`);
  let list = lines(run);
  assert.equal(list[0], 'deny * *');
  assert.ok(list.includes('allow edit *') && list.includes('deny edit ..\\*'));
  assert.ok(list.includes(`allow external_directory ${home}/*`), 'its home is readable');
  const homeWrite = list.indexOf('allow edit ../home/*');
  assert.ok(homeWrite > list.indexOf('deny edit ../*'), 'edits stay in the working folder, and the home next to it stays writable');
  for (const f of ['../home/opencode.json', '..\\home\\opencode.json', join(home, 'opencode.json'), '../home/agents/*']) {
    assert.ok(list.lastIndexOf(`deny edit ${f}`) > homeWrite, `${f} stays out of the edit tools' reach`);
  }

  // Read-only, resumed, with an agent picked and a model pinned.
  member.cliAgents = { readonly: 'maid' };
  mode('thinking');
  r = await go({ autonomy: 'readonly', sessionId: 'ses_1', model: 'lmstudio/qwen#high', systemPrompt: 'BRIEF' });
  assert.ok(r.out.ok, r.out.error);
  assert.equal(r.out.text, '17 plus 8 is 25.');
  assert.deepEqual(r.steps, ['debug agents', 'session export', 'run --format'], 'the session is checked first; a pinned model needs no lookup');
  run = r.calls[2];
  assert.deepEqual(run.args.slice(4), ['--agent', 'maid', '--model', 'lmstudio/qwen#high', '--session', 'ses_1']);
  assert.equal(run.stdin, 'do it', 'a resumed session has the brief already');
  list = lines(run);
  assert.deepEqual(list.filter((l) => l.startsWith('allow ') && !l.includes('external_directory')), ['allow read *', 'allow glob *', 'allow grep *']);

  // A session OpenCode no longer has: no run under its id.
  r = await go({ sessionId: 'ses_gone' });
  assert.equal(r.out.ok, false);
  assert.match(r.out.error ?? '', /Session not found: ses_gone/);
  assert.equal(r.out.sessionLost, true);
  assert.deepEqual(r.steps, ['debug agents', 'session export']);

  // Full access: project config loads, only the config files are kept from the edit tools; a shell change is reported.
  member.cliAgents = {};
  mode('touch');
  r = await go({ autonomy: 'full' });
  assert.ok(r.out.ok, r.out.error);
  run = r.calls[1];
  assert.ok(run.args.includes('--auto'));
  assert.equal(run.env.OPENCODE_DISABLE_PROJECT_CONFIG, undefined);
  assert.ok(rules(run).permissions.every((x: any) => x.effect === 'deny' && x.action === 'edit'));
  assert.equal(r.out.notice, t().cli.configChanged('opencode.json'));

  // A one-shot call is read-only and archived.
  mode('ping');
  r = await go({ autonomy: 'full', ephemeral: true });
  assert.equal(r.out.text, 'Pong.');
  assert.deepEqual(r.steps, ['debug agents', 'run --format']);
  assert.ok(r.calls[1].args.includes('--archived') && !r.calls[1].args.includes('--auto'));
  assert.equal(lines(r.calls[1])[0], 'deny * *');

  // Without a usable agent list there are no limits to write: no run. A plugin that fails to load is not a lost session.
  mode('noagents');
  r = await go({ sessionId: 'ses_1' });
  assert.match(r.out.error ?? '', /Plugin not found: local-format-hook/);
  assert.equal(r.out.sessionLost, false);
  assert.deepEqual(r.steps, ['debug agents']);
  for (const m of ['emptyagents', 'noid']) {
    mode(m);
    r = await go({});
    assert.equal(r.out.error, t().cli.agentsInvalid, m);
    assert.deepEqual(r.steps, ['debug agents'], m);
  }
  mode('tool');
  member.cliAgents = { auto: 'ghost' };
  r = await go({});
  assert.equal(r.out.error, t().cli.agentMissing('ghost'), 'the agent picked for the permission is gone');
  assert.deepEqual(r.steps, ['debug agents']);
  member.cliAgents = {};

  // A relative home would be resolved against a different folder by each call: refused before any.
  member.home = 'member-home';
  assert.equal((await oc.detect()).error, t().cli.homeNotAbsolute('member-home'));
  r = await go({});
  assert.equal(r.out.error, t().cli.homeNotAbsolute('member-home'));
  assert.deepEqual(r.steps, []);
  member.home = home;

  // A run that goes quiet, or on too long, is ended like Stop, with its own reason.
  mode('hang');
  member.idleSeconds = 1;
  const started = Date.now();
  r = await go({});
  assert.equal(r.out.error, t().cli.idleTimeout(1));
  member.idleSeconds = 30;
  member.maxSeconds = 1;
  r = await go({});
  assert.equal(r.out.error, t().cli.maxTimeout(1));
  member.maxSeconds = 30;
  const ac = new AbortController();
  const stopped = await oc.run({ prompt: 'do it', cwd: work, autonomy: 'auto' }, () => ac.abort(), ac.signal);
  assert.equal(stopped.error, t().cli.stopped);
  // Both also cover the CLI calls before and after the run.
  mode('slowagents');
  member.maxSeconds = 1;
  let since = Date.now();
  r = await go({});
  assert.equal(r.out.error, t().cli.maxTimeout(1));
  assert.ok(Date.now() - since < 2500, 'the agent list was cut off at the limit');
  assert.deepEqual(r.steps, ['debug agents']);
  member.maxSeconds = 30;
  mode('slowexport');
  writeFileSync(join(dir, 'calls.jsonl'), '');
  const late = new AbortController();
  const lookup = oc.run({ prompt: 'do it', cwd: work, autonomy: 'auto' }, () => {}, late.signal);
  while (!readFileSync(join(dir, 'calls.jsonl'), 'utf8').includes('"session"')) await new Promise((res) => setTimeout(res, 20));
  since = Date.now();
  late.abort();
  const after = await lookup;
  assert.ok(Date.now() - since < 1500, 'the lookup was cut off at once');
  assert.ok(!after.ok && after.error === t().cli.stopped, 'stopped during the model lookup after the run');
  assert.ok(Date.now() - started < 12_000, 'each run ended at once');
});

test('custom members: a lost session brings back their own replies; checks name them and their model (P01S10C02)', async (t) => {
  t.after(() => registerMembers([]));
  registerMembers([{ id: 'qwen', label: 'Qwen' }], mentionTaken);
  const runs: { agent: AgentId; req: RunRequest }[] = [];
  let first = true;
  let plugin = false;
  const adapters = Object.fromEntries(
    AGENT_IDS.map((id) => [
      id,
      {
        id,
        detect: async () => ({ id, installed: true }),
        async run(req, onEvent) {
          runs.push({ agent: id, req });
          if (id === 'qwen' && req.sessionId === 'ses_lost') return { ok: false, text: '', error: 'Session not found: ses_lost', sessionLost: true };
          if (id === 'qwen' && plugin) return { ok: false, text: '', error: 'Plugin not found: local-format-hook', sessionLost: false };
          if (id === 'qwen') onEvent({ kind: 'model', model: 'lmstudio/qwen' });
          const text =
            req.prompt.includes('team-plan') && !req.prompt.includes('team-status')
              ? `Plan.\n\n\`\`\`team-plan\n${JSON.stringify({ tasks: [{ id: 't1', title: 't1', agent: 'qwen', domain: 'code', tier: 'standard', dependsOn: [], task: 'do t1' }] })}\n\`\`\``
              : id === 'qwen' && first
                ? 'I picked heron.txt'
                : `${id}: done`;
          onEvent({ kind: 'text', delta: text });
          const sessionId = id !== 'qwen' ? `${id}-1` : first ? 'ses_lost' : 'ses_new';
          if (id === 'qwen') first = false;
          return { ok: true, text, sessionId };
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
  const prefs: Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: false };

  await orch.send('@Qwen pick a file name', prefs);
  assert.deepEqual(runs.map((r) => r.agent), ['qwen'], 'named alone: nobody else is asked to check it');
  await orch.send('@Qwen which file name did you pick?', prefs);
  const [lost, fresh] = runs.slice(1);
  assert.equal(lost.req.sessionId, 'ses_lost');
  assert.equal(fresh.req.sessionId, undefined, 'started afresh');
  assert.match(fresh.req.prompt, /\[Qwen\]: I picked heron\.txt/, 'with its own earlier reply in the context');
  assert.equal(orch.conversation.sessions.qwen?.id, 'ses_new');

  plugin = true;
  let from = runs.length;
  await orch.send('@Qwen still there?', prefs);
  assert.deepEqual(runs.slice(from).map((r) => r.req.sessionId), ['ses_new'], 'tried once, on its own session');
  assert.equal(orch.conversation.sessions.qwen?.id, 'ses_new', 'a plugin that failed to load keeps the session');
  plugin = false;

  from = runs.length;
  await orch.send('Build the board screen with tests', { ...prefs, mode: 'team' });
  const report = runs.slice(from).find((r) => r.req.prompt.includes('team-status'));
  assert.ok(report && report.agent !== 'qwen', 'the lead checks');
  assert.match(report.req.prompt, /- Qwen \(model: lmstudio\/qwen\)\nCheck what they handed in/);

  from = runs.length;
  await orch.send('@all which database fits?', { ...prefs, mode: 'brainstorm' });
  const summary = runs.slice(from).find((r) => r.req.ephemeral);
  assert.ok(summary && summary.agent !== 'qwen', 'a moderator sums up');
  assert.match(summary.req.prompt, /- Qwen \(model: lmstudio\/qwen\)/);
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

test('card menu: opens under the card, else lined up with its right edge, never past the view (P01S10C03)', () => {
  // A 272px side bar wraps four cards: the last one sits at the left of the second row.
  assert.equal(menuLeft({ left: 8, width: 84 }, 240, 272), 0);
  assert.equal(menuLeft({ left: 180, width: 84 }, 240, 272), 84 - 240);
  assert.equal(menuLeft({ left: 100, width: 84 }, 240, 272), 4 - 100);
  // Placed within the whole row of cards (starting at 75): still under its own card, or ending at its right edge.
  assert.equal(menuLeft({ left: 348, width: 260 }, 285, 1173, 4, 75), 348 - 75);
  assert.equal(menuLeft({ left: 890, width: 265 }, 300, 1173, 4, 75), 890 - 75 + 265 - 300);
  assert.equal(menuLeft({ left: 75, width: 260 }, 285, 1173, 4, 75), 0);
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

type CodexStep =
  | { ask: object; member?: 'ask_member' | 'reply_member'; bad?: 'thread' | 'turn' | 'call' | 'args' | 'tool' | 'ack' | 'swap'; duplicate?: boolean; early?: boolean; disconnect?: boolean }
  | { collide: true }
  | { say: string }
  | { tool: string; exit?: number; steer?: boolean }
  | { final: string }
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
  steer?: 'late' | 'wrongTurn' | 'wrongId' | 'silent' | 'drop' | 'noEcho' | 'echoFirst' | 'waitStop' | { error: string };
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
const interrupted = new Set(), waiters = [], steers = new Map();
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
  const item = { type: 'mcpToolCall', server, tool: s.member || 'ask_user', arguments: s.ask, id };
  const thread = s.bad === 'thread' ? 'other' : threadId;
  const meta = { threadId: thread, callId: s.bad === 'call' ? 'unknown' : id,
    'x-codex-turn-metadata': { thread_id: thread, turn_id: s.bad === 'turn' ? 'other' : turnId } };
  const call = async () => {
    const params = { name: s.bad === 'tool' ? 'edit' : s.bad === 'swap' ? 'reply_member' : item.tool, _meta: meta, arguments: s.bad === 'args' ? {} : s.ask };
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
  if (o.delay?.started) await sleep(o.delay.started);
  log({ started: turnId });
  send('turn/started', { turn: { id: turnId, status: 'inProgress' } });
  send('item/started', { item: { type: 'userMessage', id: 'initial' } });
  let k = 0;
  for (const s of steps) {
    const id = turnId + '-' + ++k;
    if (s.ask) await ask(threadId, turnId, id, s, send);
    else if (s.say) {
      send('item/agentMessage/delta', { itemId: id, delta: s.say.slice(0, 3) });
      send('item/agentMessage/delta', { itemId: id, delta: s.say.slice(3) });
      send('item/completed', { item: { type: 'agentMessage', id, text: s.say } });
    } else if (s.final) {
      send('item/agentMessage/delta', { itemId: id, delta: s.final });
    } else if (s.tool) {
      send('item/started', { item: { type: 'commandExecution', id, command: s.tool, status: 'inProgress' } });
      if (s.steer) {
        while (!steers.has(turnId) && !interrupted.has(turnId)) await new Promise((r) => waiters.push(r));
      }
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
    if (entry) log({ allowed: entry[1].enabled_tools });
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
  if (m.method === 'turn/steer') {
    const turnId = p.expectedTurnId;
    const send = (method, params) => out({ method, params: { threadId: p.threadId, turnId, ...params } });
    const ack = () => out({ id: o.steer === 'wrongId' ? -1 : m.id, result: { turnId: o.steer === 'wrongTurn' ? 'other' : turnId } });
    const echo = (clientId) => send('item/started', { item: { type: 'userMessage', id: 'steer-' + m.id, clientId } });
    const done = () => send('turn/completed', { turn: { id: turnId, status: 'completed' } });
    const reject = (message) => out({ id: m.id, error: { code: -32600, message } });
    const n = (steers.get(turnId) || 0) + 1;
    steers.set(turnId, n);
    wake();
    if (o.steer === 'drop') return process.exit(1);
    if (o.steer === 'waitStop') return;
    if (o.steer === 'late') {
      done();
      return setTimeout(() => reject('no active turn to steer'), 30);
    }
    if (o.steer?.error) { reject(o.steer.error); return done(); }
    if (o.steer === 'silent') return done();
    if (o.steer !== 'echoFirst') ack();
    if (o.steer === 'noEcho') return done();
    if (o.steer === 'wrongId') { echo(p.clientUserMessageId); return done(); }
    if (o.steer === 'wrongTurn') { echo(p.clientUserMessageId); return done(); }
    // A partially streamed answer may finish after the RPC reply but before the user item.
    later(m.method, () => {
      echo('not-this-steer');
      send('item/agentMessage/delta', { itemId: turnId + '-1', delta: ' end' });
      echo(p.clientUserMessageId);
      send('item/agentMessage/delta', { itemId: 'after-' + n, delta: 'after ' + n });
      if (o.steer === 'echoFirst') ack();
      log({ echoed: n });
    });
    return;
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

test('codex steer: one active tool, two tabs, only A changes course in the same turn', async (ctx) => {
  const cwd = mkdtempSync(join(tmpdir(), 'harness-steer-'));
  const hold = join(cwd, 'release');
  const fake = fakeCodex({
    scripts: {
      alpha: [{ tool: 'read 1', steer: true }, { hold }, { tool: 'read 3' }, { done: true }],
      bravo: [{ say: 'B only' }, { hold }, { done: true }],
    },
    delay: { 'turn/steer': 40 },
  });
  const codex = new CodexAdapter(() => fake.bin);
  ctx.after(() => codex.dispose());
  const a: RunInbox = {}, b: RunInbox = {};
  const left: AgentEvent[] = [], right: AgentEvent[] = [];
  const signal = new AbortController().signal;
  const first = codex.run({ cwd, prompt: 'alpha', autonomy: 'auto', inbox: a }, (e) => left.push(e), signal);
  const second = codex.run({ cwd, prompt: 'bravo', autonomy: 'full', inbox: b }, (e) => right.push(e), signal);
  await eventually(() => left.some((e) => e.kind === 'tool') && streamedText(right) === 'B only', 'both at work');
  assert.ok(a.write && b.write);
  assert.ok(!left.some((e) => e.kind === 'tool_done'));
  let taken = 0;
  const sent = a.write('read 3 first', () => taken++);
  await eventually(() => !!fake.log().find((m) => m.echoed), 'the user item arrived');
  const log = fake.log();
  const target = log.find((m) => m.turn && m.text === 'alpha');
  assert.deepEqual(log.filter((m) => m.method === 'turn/steer').map(({ params: p }) => [p.threadId, p.expectedTurnId, p.input[0].text]),
    [[target.threadId, target.turn, 'read 3 first']]);
  writeFileSync(hold, '');
  assert.deepEqual([(await first).ok, (await second).ok, await sent, taken], [true, true, 'adopted', 1]);
  assert.deepEqual(left.flatMap((e) => e.kind === 'tool' ? [e.detail] : []), ['read 1', 'read 3']);
  assert.equal(fake.log().filter((m) => m.method === 'turn/start').length, 2);
  assert.equal(streamedText(right), 'B only');
  assert.equal(a.write, undefined);
});

test('codex steer: the user item cuts after the whole sentence, even when the reply and next text share a read', async (ctx) => {
  for (const steer of [undefined, 'echoFirst'] as const) {
    const cwd = mkdtempSync(join(tmpdir(), 'harness-steer-'));
    const hold = join(cwd, 'release');
    const fake = fakeCodex({ scripts: { start: [{ final: 'original' }, { hold }, { done: true }] }, steer, delay: { 'turn/steer': 40 } });
    const codex = new CodexAdapter(() => fake.bin);
    ctx.after(() => codex.dispose());
    const inbox: RunInbox = {};
    const seen: AgentEvent[] = [], cuts: string[] = [];
    const run = codex.run({ cwd, prompt: 'start', autonomy: 'readonly', inbox }, (e) => seen.push(e), new AbortController().signal);
    await eventually(() => streamedText(seen) === 'original', 'already streaming');
    assert.ok(inbox.write);
    const delivery = inbox.write('correct', () => cuts.push(streamedText(seen)));
    await eventually(() => streamedText(seen).includes('after 1'), 'continued before turn end');
    assert.deepEqual(cuts, ['original end']);
    writeFileSync(hold, '');
    assert.equal((await run).ok, true);
    assert.equal(await delivery, 'adopted');
    assert.equal(fake.log().filter((m) => m.method === 'turn/start').length, 1);
  }
});

test('codex steer: two early messages wait for turn/started and are sent one at a time', async (ctx) => {
  const cwd = mkdtempSync(join(tmpdir(), 'harness-steer-'));
  const hold = join(cwd, 'release');
  const fake = fakeCodex({ scripts: { start: [{ hold }, { done: true }] }, delay: { started: 50, 'turn/steer': 35 } });
  const codex = new CodexAdapter(() => fake.bin);
  ctx.after(() => codex.dispose());
  const inbox: RunInbox = {};
  const run = codex.run({ cwd, prompt: 'start', autonomy: 'auto', inbox }, () => {}, new AbortController().signal);
  assert.ok(inbox.write, 'available before acquire');
  const cuts: string[] = [];
  const writes = ['one', 'two'].map((text) => inbox.write!(text, () => cuts.push(text)));
  await eventually(() => cuts.length === 2, 'both taken while still active');
  writeFileSync(hold, '');
  assert.ok((await run).ok);
  assert.deepEqual(await Promise.all(writes), ['adopted', 'adopted']);
  assert.deepEqual(cuts, ['one', 'two']);
  const log = fake.log();
  const steers = log.filter((m) => m.method === 'turn/steer');
  assert.deepEqual(steers.map((m) => m.params.input[0].text), ['one', 'two']);
  assert.equal(new Set(steers.map((m) => m.params.clientUserMessageId)).size, 2);
  assert.ok(log.findIndex((m) => m.started) < log.indexOf(steers[0]));
  assert.ok(log.findIndex((m) => m.echoed === 1) < log.indexOf(steers[1]));
  assert.equal(log.filter((m) => m.method === 'turn/start').length, 1);
});

test('codex steer: no write before a stop or a failed resume; a stop after sending never writes the second message', async (ctx) => {
  for (const when of ['early', 'lost', 'waiting']) {
    const fake = fakeCodex({ scripts: { start: [{ waitInterrupt: true }] }, delay: { 'turn/start': 80 }, steer: 'waitStop' });
    const codex = new CodexAdapter(() => fake.bin);
    ctx.after(() => codex.dispose());
    const inbox: RunInbox = {};
    const ac = new AbortController();
    const run = codex.run({ cwd: fake.dir, prompt: 'start', sessionId: when === 'lost' ? 'gone' : undefined, autonomy: 'auto', inbox }, () => {}, ac.signal);
    assert.ok(inbox.write);
    const one = inbox.write('one'), two = inbox.write('two');
    if (when !== 'lost') {
      await eventually(() => fake.log().some((m) => m.method === (when === 'early' ? 'turn/start' : 'turn/steer')), 'before stop');
      ac.abort();
    }
    assert.equal((await run).ok, false);
    assert.deepEqual(await Promise.all([one, two]), [when === 'waiting' ? 'unconfirmed' : 'missed', 'missed']);
    assert.equal(fake.log().filter((m) => m.method === 'turn/steer').length, when === 'waiting' ? 1 : 0);
    assert.equal(inbox.write, undefined);
  }
});

test('codex steer: confirmed, explicitly missed and uncertain delivery are distinct at turn end', async (ctx) => {
  for (const [steer, expected] of [
    ['noEcho', 'adopted'], ['drop', 'unconfirmed'], ['wrongTurn', 'unconfirmed'], ['wrongId', 'unconfirmed'],
    [{ error: 'failed to steer turn: busy' }, 'unconfirmed'], [{ error: 'cannot steer a review turn' }, 'missed'],
    [{ error: 'expected active turn id X but found Y' }, 'missed'], [{ error: 'Invalid request: unknown method' }, 'missed'],
    [{ error: 'Input exceeds the maximum length of 1048576 characters.' }, 'missed'], [{ error: 'thread not found: T1' }, 'missed'],
  ] as const) {
    const fake = fakeCodex({ scripts: { main: [{ hang: true }] }, steer });
    const codex = new CodexAdapter(() => fake.bin);
    ctx.after(() => codex.dispose());
    const inbox: RunInbox = {};
    let taken = 0;
    const run = codex.run({ cwd: fake.dir, prompt: 'main', autonomy: 'auto', inbox }, () => {}, new AbortController().signal);
    assert.ok(inbox.write);
    let delivery: string | undefined;
    void inbox.write('new step', () => taken++).then((how) => (delivery = how));
    await run;
    assert.equal(delivery, expected, JSON.stringify(steer));
    assert.equal(taken, expected === 'adopted' ? 1 : 0);
    assert.equal(fake.log().filter((m) => m.method === 'turn/start').length, 1);
  }
});

test('codex steer: a late refusal resumes once with the same permissions; lost delivery stays on the card', async (ctx) => {
  for (const steer of ['late', 'drop', 'silent', 'wrongTurn', 'echoFirst', 'waitStop'] as const) {
    const hold = join(mkdtempSync(join(tmpdir(), 'harness-steer-')), 'release');
    const fake = fakeCodex({
      scripts: {
        correction: [{ say: 'read it' }, { done: true }],
        second: [{ say: 'read both' }, { done: true }],
        primary: steer === 'echoFirst' ? [{ final: 'original' }, { hold }, { done: true }] : steer === 'waitStop' ? [{ waitInterrupt: true }] : [{ hang: true }],
      },
      // Two more steers can queue before the server returns an ambiguous reply to the first.
      delay: steer === 'wrongTurn' ? { started: 150 } : undefined,
      threads: { T1: [0, 0, 0] }, steer,
    });
    const codex = new CodexAdapter(() => fake.bin);
    ctx.after(() => codex.dispose());
    const adapters = { claude: codex, codex, gemini: codex } as Record<AgentId, AgentAdapter>;
    const prefs = { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: false } as const;
    const session = new ChatSession('panel', prefs, {
      adapters,
      router: new Router(() => config, adapters, () => fake.dir),
      log: { info: () => {}, error: () => {} },
      cwd: () => fake.dir, available: () => ['codex'], limits: () => ({}),
      onLimits: () => {}, onExhausted: () => {}, onRunEnd: () => {}, maxIterations: () => 1, maxHandoffs: () => 0,
    }, { save: async () => {} } as any, () => {}, () => {}, () => {});
    const run = session.run({ type: 'send', text: '@codex primary', prefs });
    await eventually(() => fake.log().some((m) => steer === 'wrongTurn' ? m.turn : m.started), 'Codex has a turn');
    await session.run({ type: 'send', text: '@codex correction', prefs: { ...prefs, autonomy: 'full' }, priority: true });
    const conv = session.orch.conversation;
    const card = conv.followups![0];
    assert.equal(card.steering, true);
    assert.equal(session.orch.retract(card.id), false);
    if (steer === 'wrongTurn') {
      for (const text of ['@codex second', '@codex third']) await session.run({ type: 'send', text, prefs, priority: true });
    }
    if (steer === 'echoFirst') {
      await eventually(() => conv.messages.some((m) => m.steered), 'the message is shown before turn end');
      writeFileSync(hold, '');
    }
    if (steer === 'waitStop') {
      await eventually(() => fake.log().some((m) => m.method === 'turn/steer'), 'request sent before stop');
      await session.run({ type: 'stop' });
    }
    await run;
    const starts = fake.log().filter((m) => m.method === 'turn/start');
    assert.equal(fake.log().filter((m) => m.method === 'turn/steer').length, 1);
    assert.equal(conv.sessions.codex?.id, 'T1');
    if (steer === 'echoFirst') {
      assert.equal(starts.length, 1);
      const answers = conv.messages.filter((m) => m.agent === 'codex');
      const posted = conv.messages.filter((m) => m.steered);
      assert.equal(answers.length, 1);
      assert.deepEqual(posted.map((m) => [messageText(m), m.steered]), [['@codex correction', ['codex']]]);
      assert.deepEqual(answers[0].splits, [{ at: 1, message: posted[0].id }]);
      assert.deepEqual(answers[0].parts.map((p) => p.type === 'text' && p.text), ['original end', 'after 1']);
      assert.equal(conv.followups, undefined);
      continue;
    }
    assert.ok(!conv.messages.some((m) => m.steered));
    if (steer === 'waitStop') {
      assert.equal(starts.length, 1);
      assert.deepEqual(session.orch.returned, [{ id: card.id, text: '@codex correction' }], 'a stop before confirmation returns the text only once');
      continue;
    }
    if (steer === 'late') {
      assert.equal(starts.length, 2);
      assert.deepEqual(starts.map((m) => [m.params.threadId, m.params.sandboxPolicy.type]), [['T1', 'readOnly'], ['T1', 'readOnly']]);
      assert.equal(fake.log().filter((m) => m.method === 'thread/resume').length, 1);
      assert.equal(starts[1].params.input[0].text.match(/correction/g)?.length, 1);
      assert.equal(conv.followups, undefined);
    } else {
      if (steer === 'wrongTurn') {
        assert.equal(starts.length, 2, 'only the unsent copies are read after the run');
        const next = starts[1].params.input[0].text;
        assert.match(next, /second[\s\S]*third/);
        assert.doesNotMatch(next, /@codex correction/);
        assert.equal(conv.followups?.length, 1);
      } else assert.equal(starts.length, 1, 'no auto-retry');
      assert.equal(conv.followups?.[0], card);
      assert.ok('unconfirmed' in card && card.unconfirmed);
      assert.equal(card.steering, undefined);
      session.orch.load(JSON.parse(JSON.stringify(conv)));
      session.orch.stop();
      assert.deepEqual(session.orch.conversation.followups, [card]);
      assert.deepEqual(session.orch.returned, []);
      assert.ok(session.orch.retract(card.id));
      assert.deepEqual(session.orch.returned, [{ id: card.id, text: '@codex correction' }]);
    }
  }
});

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

test('claude adapter (P01S14C02): "stop this turn only" interrupts the turn in progress, the first or one a task woke, and keeps the input open until the tasks report; refused, repeated, between turns or broken off later, it says so', async () => {
  // The stand-in answers an interrupt the way Claude Code 2.1.345 did: the turn ends with error_during_execution. A
  // background task still running when the input closes ends with the process, without a report.
  const dir = mkdtempSync(join(tmpdir(), 'harness-stop-turn-'));
  const bin = join(dir, 'cli');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const ev = (o) => JSON.stringify(o);
const out = (...l) => console.log(l.join('\\n'));
const running = new Set();
const turn = (...l) => out(ev({ type: 'system', subtype: 'init', session_id: 'S1' }), ...l);
const start = (id) => { running.add(id); out(ev({ type: 'system', subtype: 'task_started', task_id: id, tool_use_id: 't' + id, description: 'Task ' + id, is_backgrounded: true })); };
const end = (id) => { running.delete(id); out(ev({ type: 'system', subtype: 'task_notification', task_id: id, status: 'completed' })); };
const tool = ev({ type: 'assistant', message: { id: 'm-tool', content: [{ type: 'tool_use', id: 'tf', name: 'Bash', input: { command: 'sleep 90', description: 'Wait' } }] } });
const say = (t) => ev({ type: 'assistant', message: { id: 'm-' + t, content: [{ type: 'text', text: t }] } });
const done = (t) => ev({ type: 'result', subtype: 'success', result: t });
const stopped = ev({ type: 'result', subtype: 'error_during_execution', is_error: true });
const cut = ev({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tf', is_error: true, content: 'stopped while running' }] } });
let mode = '';
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('close', () => process.exit(running.size ? 1 : 0));
rl.on('line', (l) => {
  const m = JSON.parse(l);
  if (m.type === 'user') {
    mode = m.message.content[0].text;
    turn();
    if (mode === 'wake') {
      start('A'); start('B'); out(done('Started.'));
      return setTimeout(() => { end('B'); turn(tool); }, 400);
    }
    if (mode === 'bg' || mode === 'crash') start('X');
    return out(tool);
  }
  if (m.type !== 'control_request') return;
  const answer = (subtype, error) => out(ev({ type: 'control_response', response: { subtype, request_id: m.request_id, error } }));
  // Refused, the turn goes on and here runs out of turns: its own error, not a stop.
  if (mode === 'refuse') { answer('error', 'not now'); return setTimeout(() => out(cut, say('Kept going.'), ev({ type: 'result', subtype: 'error_max_turns', is_error: true })), 50); }
  setTimeout(() => {
    answer('success');
    out(cut, stopped);
    if (mode === 'bg') setTimeout(() => { end('X'); turn(say('Tests passed.'), done('Tests passed.')); }, 300);
    if (mode === 'wake') setTimeout(() => { end('A'); turn(say('Both done.'), done('Both done.')); }, 300);
    if (mode === 'crash') setTimeout(() => { end('X'); turn(say('Tests passed, now')); setTimeout(() => process.exit(1), 100); }, 300);
  }, mode === 'twice' ? 200 : 0);
});
`,
  );
  chmodSync(bin, 0o755);
  if (process.platform === 'win32') writeFileSync(`${bin}.cmd`, '@node "%~dp0cli" %*\r\n');
  const start = (mode: string) => {
    const box: RunInbox = {};
    const events: AgentEvent[] = [];
    const out = new ClaudeAdapter(() => bin).run({ prompt: mode, cwd: dir, autonomy: 'full', inbox: box }, (e) => events.push(e), new AbortController().signal);
    return { box, events, out };
  };
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(ok());
  };
  const working = (r: { events: AgentEvent[] }) => until(() => r.events.some((e) => e.kind === 'tool'));
  const ends = (r: { events: AgentEvent[] }) => r.events.flatMap((e) => (e.kind === 'tool_done' ? [[e.ok, e.stopped]] : []));

  // A background task running: the turn stops, the task finishes and wakes the run, which reports and ends well.
  const bg = start('bg');
  await working(bg);
  assert.deepEqual(await bg.box.interrupt!(), { ok: true });
  const reported = await bg.out;
  assert.deepEqual([reported.ok, reported.stopped, reported.text], [true, undefined, 'Tests passed.']);
  assert.deepEqual(bg.events.flatMap((e) => (e.kind === 'background' ? [e.status] : [])), ['running', 'completed']);
  assert.deepEqual(ends(bg), [[false, true]], 'the tool the stop cut off ended stopped, not failed');

  // Between turns, the result in and two tasks running, there is nothing to stop; once B wakes Claude, that turn can
  // be stopped on its own and A still finishes and reports.
  const wake = start('wake');
  await until(() => wake.events.some((e) => e.kind === 'turn' && e.ended));
  assert.deepEqual(await wake.box.interrupt!(), { ok: false, reason: t().cli.noTurn });
  await until(() => wake.events.some((e) => e.kind === 'turn' && !e.ended));
  assert.deepEqual(await wake.box.interrupt!(), { ok: true });
  const both = await wake.out;
  assert.deepEqual([both.ok, both.text], [true, 'Both done.']);

  // Nothing in the background: the run ends stopped, not failed.
  const fg = start('fg');
  await working(fg);
  assert.deepEqual(await fg.box.interrupt!(), { ok: true });
  assert.deepEqual(await fg.out.then((o) => [o.ok, o.stopped, o.error]), [false, true, t().cli.stopped]);

  // Stopped, then a turn the task woke breaks off: that is the CLI failing, not the CEO stopping.
  const crash = start('crash');
  await working(crash);
  assert.deepEqual(await crash.box.interrupt!(), { ok: true });
  assert.deepEqual(await crash.out.then((o) => [o.ok, o.stopped, o.error]), [false, undefined, t().cli.exited('claude', 1)]);

  // Pressed twice before the CLI answers: the second does nothing.
  const twice = start('twice');
  await working(twice);
  const first = twice.box.interrupt!();
  assert.deepEqual(await twice.box.interrupt!(), { ok: false, reason: t().cli.noTurn });
  assert.deepEqual(await first, { ok: true });
  await twice.out;

  // Refused: the panel hears why, the turn goes on and ends as it would have, here with an error of its own.
  const refused = start('refuse');
  await working(refused);
  assert.deepEqual(await refused.box.interrupt!(), { ok: false, reason: 'not now' });
  const kept = await refused.out;
  assert.deepEqual([kept.ok, kept.stopped, kept.error, kept.text], [false, undefined, 'error_max_turns', 'Kept going.']);
  assert.deepEqual(ends(refused), [[false, undefined]], 'refused, a tool that fails failed');
});

test('stop this turn only (P01S14C02): only the turn of the run with background tasks stops, everyone else works on; once it did stop nothing follows it; refused, the queue and the handoff stay; a choice for changed work does nothing', async () => {
  let refuse = false;
  // The CLI ended the run after the interrupt with no turn after it (its task ended with it).
  let endStopped = false;
  let interrupts = 0;
  let wake!: () => void;
  const claude = {
    id: 'claude',
    detect: async () => ({ id: 'claude', installed: true }),
    async run(req: RunRequest, onEvent: (e: AgentEvent) => void, signal: AbortSignal) {
      onEvent({ kind: 'session', id: 'S1' });
      onEvent({ kind: 'tool', id: 't1', name: 'Bash', detail: 'Wait' });
      onEvent({ kind: 'background', id: 'T', description: 'Tests', status: 'running' });
      const woke = new Promise<'woke'>((r) => (wake = () => r('woke')));
      req.inbox!.interrupt = async () => {
        interrupts++;
        if (refuse) return { ok: false, reason: 'not now' };
        onEvent({ kind: 'tool_done', id: 't1', ok: false, stopped: true });
        onEvent({ kind: 'turn', ended: true });
        if (endStopped) setTimeout(() => wake(), 0);
        return { ok: true };
      };
      const aborted = new Promise<'aborted'>((r) => signal.addEventListener('abort', () => r('aborted')));
      if ((await Promise.race([woke, aborted])) === 'aborted') return { ok: false, text: '', sessionId: 'S1' };
      if (endStopped) {
        onEvent({ kind: 'background', id: 'T', status: 'stopped' });
        return { ok: false, stopped: true, text: '', error: t().cli.stopped, sessionId: 'S1' };
      }
      onEvent({ kind: 'background', id: 'T', status: 'completed' });
      onEvent({ kind: 'turn', ended: false });
      onEvent({ kind: 'text', delta: 'Tests passed. @codex please check.' });
      return { ok: true, text: '', sessionId: 'S1' };
    },
  } as unknown as AgentAdapter;
  let codexRuns = 0;
  let codexGo!: () => void;
  const codex = {
    id: 'codex',
    detect: async () => ({ id: 'codex', installed: true }),
    async run(_req: RunRequest, onEvent: (e: AgentEvent) => void, signal: AbortSignal) {
      codexRuns++;
      onEvent({ kind: 'session', id: 'C1' });
      const go = new Promise<'go'>((r) => (codexGo = () => r('go')));
      const aborted = new Promise<'aborted'>((r) => signal.addEventListener('abort', () => r('aborted')));
      if ((await Promise.race([go, aborted])) === 'aborted') return { ok: false, text: '', sessionId: 'C1' };
      onEvent({ kind: 'text', delta: 'Codex idea.' });
      return { ok: true, text: '', sessionId: 'C1' };
    },
  } as unknown as AgentAdapter;
  const adapters = { claude, codex, gemini: codex } as Record<AgentId, AgentAdapter>;
  const store = { save: async () => {}, setLast: async () => {} } as any;
  const session = new ChatSession(
    'panel',
    { mode: 'brainstorm', profile: 'balanced', autonomy: 'readonly', autopilot: false },
    {
      adapters,
      router: new Router(() => ({ classifier: 'heuristic', affinity: {}, models: {}, strengths: {} }), adapters, () => tmpdir()),
      log: { info: () => {}, error: () => {} },
      cwd: () => tmpdir(),
      available: () => ['claude', 'codex'],
      limits: () => ({}),
      onLimits: () => {},
      onExhausted: () => {},
      onRunEnd: () => {},
      maxIterations: () => 1,
      maxHandoffs: () => 3,
    },
    store,
    () => {},
    () => {},
    () => {},
  );
  const orch = session.orch;
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(ok());
  };
  const of = (agent: AgentId) => orch.conversation.messages.filter((m) => m.agent === agent).at(-1)!;
  const tools = (agent: AgentId) => of(agent).parts.flatMap((p) => (p.type === 'tool' ? [p.status] : []));
  const chat = () => orch.conversation.id;
  const prefs = session.prefs;
  const auto = { ...prefs, mode: 'auto' } as const;

  // Both answer at once; Claude's tests run in the background. Stopping Claude's turn leaves Codex writing.
  const round = orch.send('ideas for the release', prefs);
  await until(() => orch.backgroundRunning().claude === 1 && codexRuns === 1);
  const work = stopWork(orch.conversation.messages);
  assert.deepEqual([work.runs.length, work.tasks, work.turn], [2, ['T'], true]);
  assert.equal(orch.sameWork('another chat', work), false);
  assert.equal(orch.sameWork(chat(), { ...work, runs: work.runs.slice(1) }), false, 'a run ended since');
  assert.equal(orch.sameWork(chat(), { ...work, tasks: ['S'] }), false, 'another task since');
  assert.equal(orch.sameWork(chat(), work), true);
  assert.deepEqual(await orch.stopTurn(), { ok: true });
  assert.deepEqual([interrupts, of('claude').status, of('claude').turnStopped, of('codex').status], [1, 'streaming', true, 'streaming'], 'Codex works on');
  assert.deepEqual(tools('claude'), ['stopped'], 'the tool the stop cut off is stopped, not failed');
  assert.equal(stopWork(orch.conversation.messages).turn, false, 'Codex writing is no turn of Claude to stop');
  codexGo();
  await until(() => of('codex').status === 'done');
  assert.equal(messageText(of('codex')), 'Codex idea.');
  wake();
  await round;
  assert.deepEqual([of('claude').status, of('claude').turnStopped, of('claude').background![0].status, messageText(of('claude'))], ['done', undefined, 'completed', 'Tests passed. @codex please check.']);
  assert.deepEqual([codexRuns, orch.conversation.messages.some((m) => m.kind === 'synthesis')], [1, false], 'nothing follows the stopped turn');

  // Alone, its answer names a colleague: no handoff follows a turn the CEO stopped.
  const alone = orch.send('@claude run the tests', auto);
  await until(() => orch.backgroundRunning().claude === 1);
  assert.deepEqual(await orch.stopTurn(), { ok: true });
  wake();
  await alone;
  assert.deepEqual([of('claude').status, codexRuns], ['done', 1], 'no handoff');
  // With only the background task left there is no turn to stop, and nothing else is touched.
  const late = orch.send('@claude run the tests', auto);
  await until(() => orch.backgroundRunning().claude === 1);
  assert.deepEqual(await orch.stopTurn(), { ok: true });
  assert.deepEqual(await orch.stopTurn(), { ok: false, reason: t().cli.noTurn });
  wake();
  await late;

  // The CLI ends the run right after the interrupt: stopped, not failed.
  endStopped = true;
  const cut = orch.send('@claude run the tests', auto);
  await until(() => orch.backgroundRunning().claude === 1);
  assert.deepEqual(await orch.stopTurn(), { ok: true });
  await cut;
  assert.deepEqual([of('claude').status, of('claude').error], ['stopped', undefined]);
  endStopped = false;

  // Refused: the run goes on as it was, to its handoff.
  refuse = true;
  const handoff = orch.send('@claude run the tests', auto);
  await until(() => orch.backgroundRunning().claude === 1);
  assert.deepEqual(await orch.stopTurn(), { ok: false, reason: 'not now' });
  assert.deepEqual([of('claude').status, of('claude').turnStopped], ['streaming', undefined]);
  wake();
  await until(() => codexRuns === 2);
  codexGo();
  await handoff;
  assert.deepEqual([of('claude').status, of('codex').status], ['done', 'done'], 'the handoff went on');

  // Refused with a message queued behind: the queue keeps it. A choice for work that has changed since does nothing at
  // all; End everything, chosen for the work as it is, stops it all as Stop always did.
  void session.run({ type: 'send', text: '@claude run the tests', prefs: auto });
  await until(() => orch.backgroundRunning().claude === 1);
  await session.run({ type: 'send', text: '@codex then the docs', prefs: auto });
  const asked = stopWork(orch.conversation.messages);
  await session.run({ type: 'stop', turn: true, chat: chat(), runs: asked.runs, tasks: asked.tasks });
  assert.deepEqual([session.queue.length, of('claude').status, of('claude').turnStopped], [1, 'streaming', undefined]);
  await session.run({ type: 'stop', chat: chat(), runs: asked.runs, tasks: ['gone'] });
  assert.deepEqual([session.queue.length, of('claude').status], [1, 'streaming']);
  await session.run({ type: 'stop', chat: chat(), runs: asked.runs, tasks: asked.tasks });
  await until(() => !orch.running);
  assert.deepEqual([of('claude').status, of('claude').background![0].status, session.queue.length, codexRuns], ['stopped', 'stopped', 0, 2]);
  assert.deepEqual(tools('claude'), ['stopped'], 'a tool End everything cut off is stopped, not failed');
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
  const valid = { answers: { 0: { options: ['0'], text: 'Only API' }, 1: { options: ['0', '1'], text: 'C' } } };
  b.registry.answer(a.card.id, valid);
  assert.equal(b.lines.length, 0);
  a.ask('1');
  a.ask('2');
  a.ask('write', 'Write');
  assert.equal(a.owner.questions!.length, 2);
  assert.equal(a.lines.shift().response.behavior, 'deny');
  for (const bad of [{ options: ['0', '1'] }, { options: ['0'], text: '   ' }, { options: ['x'] }, { options: [] }]) {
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
  assert.deepEqual(r.response.updatedInput.answers, { 'Which?': 'Unit, Only API', 'Suites?': 'A, B, C' });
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
    cwd, inbox: {}, autonomy: 'readonly', prompt: 'Test', askUser: () => assert.fail('unexpected card'), ...flags,
  }, () => {}, new AbortController().signal);
  for (const flags of [{ ephemeral: true }, { jsonSchema: {} }, { noTools: true }, { side: true }]) {
    assert.equal((await run(flags)).text, 'Ready?');
  }
  const unsupported = await run({});
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.error, t().question.unsupported);
  const wake = await run({ memberTool: () => assert.fail('missing channel'), answering: true, sessionId: 'old' });
  assert.equal(wake.error, t().question.unsupported);
  assert.equal(wake.sessionId, 'old');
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

// Synthetic extra IDs exercise the graph before other transports are added.
function memberPage(names = ['a', 'b', 'c', 'd', 'e']) {
  const registry = new MemberQuestions({ changed() {}, unavailable: () => undefined, wake: () => assert.fail('unexpected wake') });
  function open(name: string) {
    const agent = name as AgentId;
    const owner: ChatMessage = { id: name, role: 'agent', agent, parts: [], status: 'streaming', createdAt: 0 };
    const inputs: string[] = [];
    const inbox: RunInbox = { write: async (text) => { inputs.push(text); return 'adopted'; } };
    const run = registry.open(agent, owner, inbox);
    const call = (name: 'ask_member' | 'reply_member', args: object) => {
      const log: any[] = [];
      const ack = run.tool(name, args, (value) => { log.push(value); return true; });
      return { log, ack };
    };
    return {
      owner, inbox, inputs, close: run.close, call,
      ask(member: string, extra = {}) {
        const r = call('ask_member', { member, question: 'Which suite?', ...extra });
        const card = owner.questions!.at(-1)!;
        return { ...r, card, id: card.id };
      },
      reply(question_id: string, ...answer: string[]) {
        return call('reply_member', { question_id, answer });
      },
    };
  }
  return { registry, open, runs: names.map(open) };
}

test('P01S15C03: rotate the last waiter, return an early answer once via the right tool', () => {
  for (const size of [2, 3, 4]) for (let n = 0; n < size; n++) {
    const { runs } = memberPage();
    const circle = runs.slice(n, size).concat(runs.slice(0, n));
    const last = circle[size - 1];
    const next = (i: number) => circle[(i + 1) % size];
    const outside = runs[4].ask(last.owner.id);
    const qs = circle.map((run, i) => run.ask(next(i).owner.id));
    assert.deepEqual(qs.map((q) => q.log.length), circle.map((r) => Number(r === last)));
    assert.deepEqual(qs.at(-1)!.log, [{ status: 'pending', question_id: qs.at(-1)!.id }]);
    qs.at(-1)!.ack(true);
    assert.equal(waitingForUser({ messages: runs.map((r) => r.owner) }), false);
    for (let i = 0; i < size; i++) {
      assert.equal(next(i).owner.incoming!.at(-1)!.id, qs[i].id);
      assert.equal(qs[i].card.member!.work, next(i).owner.id);
      assert.equal(next(i).inputs.length, next(i) === last ? 2 : 1);
      assert.ok(next(i).inputs.at(-1)!.includes(qs[i].id));
    }
    const early = circle[0].reply(qs.at(-1)!.id, 'early');
    assert.deepEqual(early.log, [{ accepted: qs.at(-1)!.id }]);
    assert.equal(qs.at(-1)!.card.status, 'sending');
    const received = last.reply(qs[size - 2].id, 'ok');
    assert.deepEqual(received.log, [{ accepted: qs[size - 2].id, result: {
      status: 'answered', question_id: qs.at(-1)!.id, answer: ['early'], by: circle[0].owner.id,
    } }]);
    received.ack(true);
    for (let i = size - 3; i >= 0; i--) next(i).reply(qs[i].id, 'ok');
    for (const q of qs.slice(0, -1)) {
      assert.equal(q.log[0].question_id, q.id);
      assert.deepEqual(q.log[0].answer, ['ok']);
      q.ack(true);
    }
    assert.deepEqual(qs.map((q) => [q.card.status, q.log.length]), qs.map(() => ['answered', 1]));
    assert.equal(outside.log.length, 0);
    assert.deepEqual(last.reply(outside.id, 'ok').log, [{ accepted: outside.id }]);
  }
});

test('P01S15C03: follow-up closes a cycle through a held reply, old edges do not count', () => {
  const { runs: [a, b, c] } = memberPage();
  const x = a.ask('b'), y = b.ask('a');
  const held = b.reply(x.id, 'First');
  assert.equal(held.log.length, 0);
  const z = a.ask('b');
  assert.deepEqual(z.log, [{ status: 'pending', question_id: z.id }]);
  const collect = a.reply(y.id, 'Second');
  assert.equal(held.log[0].accepted, x.id);
  assert.equal(held.log[0].result.question_id, y.id);
  assert.equal(collect.log.length, 0);
  const end = b.reply(z.id, 'Third');
  assert.deepEqual(collect.log[0].result.answer, ['Third']);
  assert.equal(collect.log[0].result.question_id, z.id);
  assert.deepEqual(end.log, [{ accepted: z.id }]);
  assert.deepEqual([x, y, z, held, collect].map((r) => r.log.length), [1, 1, 1, 1, 1]);
  const clean = a.ask('b'), another = a.ask('c'), also = c.ask('b');
  assert.deepEqual([clean, another, also].map((r) => r.log.length), [0, 0, 0]);
});

test('P01S15C03: waiting after giving a reply can itself close a cycle', () => {
  const { runs: [a, b, c] } = memberPage();
  const first = a.ask('b');
  const own = b.ask('a');
  const extra = c.ask('b');
  const receipt = b.reply(extra.id, 'Outside');
  assert.deepEqual(receipt.log, [{ accepted: extra.id, result: { status: 'pending', question_id: own.id } }]);
  assert.equal(extra.log[0].answer[0], 'Outside');
  const held = b.reply(first.id, 'First');
  assert.equal(held.log.length, 0);
  a.reply(own.id, 'Second');
  assert.equal(held.log[0].result.answer[0], 'Second');
  assert.equal(receipt.log.length, 1);
});

test('P01S15C03: only explicit, current reverse clarification releases the original', () => {
  const { runs: [a, b, c] } = memberPage();
  const page2 = memberPage();
  const original = a.ask('b');
  const bad = (m: typeof a, member: string, id: string) =>
    assert.ok(m.call('ask_member', { member, question: 'Scope?', clarifies: id }).log[0].error);
  bad(b, 'c', original.id);
  bad(c, 'a', original.id);
  bad(page2.runs[1], 'a', original.id);
  assert.equal(original.log.length, 0);
  const clarify = b.ask('a', { clarifies: original.id });
  assert.equal(clarify.card.member!.clarifies, original.id);
  assert.equal(clarify.log.length, 0);
  assert.equal(original.log[0].status, 'pending');
  const held = a.reply(clarify.id, 'Integration');
  assert.deepEqual(clarify.log[0].answer, ['Integration']);
  assert.equal(held.log.length, 0);
  const repeat = b.ask('a', { clarifies: original.id });
  assert.equal(held.log[0].result.status, 'pending');
  const now = a.reply(repeat.id, 'CI');
  b.reply(original.id, 'failed-test');
  assert.equal(now.log[0].result.question_id, original.id);
  assert.deepEqual(now.log[0].result.answer, ['failed-test']);
  assert.equal(original.log.length, 1);
  bad(b, 'a', original.id);
  const other = a.ask('b');
  const unmarked = b.ask('a');
  const marked = b.ask('a', { clarifies: other.id });
  assert.equal(unmarked.log[0].status, 'pending');
  const again = a.ask('b', { clarifies: unmarked.id });
  assert.equal(unmarked.log.length, 1);
  assert.equal(marked.log.length, 0);
  assert.equal(again.log[0].status, 'pending');
});

test('P01S15C03: only the designated live work can answer and invalid choices remain correctable', () => {
  const { registry, runs: [a, b, c], open } = memberPage();
  const x = a.ask('b', { options: ['A', 'B'] });
  const foreign = memberPage().runs[1];
  for (const wrong of [c, foreign, a]) assert.ok(wrong.reply(x.id, 'A').log[0].error);
  for (const invalid of [[], ['Z'], ['A', 'B'], ['A', 'A']]) assert.ok(b.reply(x.id, ...invalid).log[0].error);
  assert.ok(b.reply('ask_user-id', 'A').log[0].error);
  for (const bad of [{ secret: true }, { authorize: true }, { options: ['a', 'a'] }]) {
    assert.ok(a.call('ask_member', { member: 'b', question: 'Test', ...bad }).log[0].error);
  }
  registry.answer(x.id, { answers: { 0: { options: [], text: 'Z' } } });
  assert.equal(x.card.status, 'waiting');
  assert.equal(x.card.invalid, '0');
  assert.equal(x.log.length, 0);
  b.reply(x.id, 'B');
  assert.equal(x.card.status, 'sending');
  registry.answer(x.id, { cancel: true });
  x.ack(true);
  assert.equal(x.card.status, 'answered');
  assert.deepEqual(x.log[0].answer, ['B']);
  assert.equal(x.log.length, 1);
  const multi = a.ask('b', { options: ['A', 'B'], multiSelect: true, allowOther: true });
  b.reply(multi.id, 'A', 'extra');
  assert.deepEqual(multi.log[0].answer, ['A', 'extra']);
  multi.ack(false);
  assert.equal(multi.card.member?.failure, 'unconfirmed');
  b.close();
  const fresh = open('b');
  const y = a.ask('b');
  assert.ok(b.reply(y.id, 'stale').log[0].error);
  fresh.reply(y.id, 'Current');
  assert.equal(y.log[0].answer[0], 'Current');
});

test('P01S15C03: proxy or cancel either card; only an orphaned result uses directed input', async () => {
  for (const clarify of [true, false]) for (const cancel of [true, false]) for (const answerFirst of [true, false]) {
    const { registry, runs: [a, b] } = memberPage();
    const x = a.ask('b');
    const y = b.ask('a', clarify ? { clarifies: x.id } : {});
    const [pending, held, sender, responder] = clarify ? [x, y, a, b] : [y, x, b, a];
    const intervene = (id: string) => {
      assert.ok(registry.answer(id, cancel ? { cancel: true } : { answers: { 0: { options: [], text: 'Proxy' } } }));
      registry.answer(id, cancel ? { answers: { 0: { options: [], text: 'late' } } } : { cancel: true });
    };
    if (answerFirst) intervene(pending.id);
    intervene(held.id);
    if (!answerFirst) intervene(pending.id);
    await Promise.resolve();
    assert.equal(held.log.length, 1);
    assert.equal(held.log[0].status, cancel ? 'cancelled' : 'answered');
    assert.equal(pending.log.length, 1);
    assert.equal(pending.log[0].status, 'pending');
    assert.equal(sender.inputs.length, 2);
    assert.equal(responder.inputs.length, 1);
    assert.ok(sender.inputs[1].includes(pending.id));
    assert.ok(sender.inputs[1].includes(cancel ? 'cancelled' : 'Proxy'));
    held.ack(true);
    assert.equal(held.card.status, cancel ? 'cancelled' : 'answered');
    assert.equal(pending.card.status, held.card.status);
    assert.ok(sender.reply(held.id, 'late').log[0].error);
    assert.ok(responder.reply(pending.id, 'late').log[0].error);
  }
  const { registry, runs: [a, b] } = memberPage();
  const original = a.ask('b'), clarify = b.ask('a', { clarifies: original.id });
  registry.answer(clarify.id, { cancel: true });
  assert.equal(original.card.status, 'waiting');
  assert.ok(a.reply(clarify.id, 'late').log[0].error);
  b.reply(original.id, 'default');
  await Promise.resolve();
  assert.equal(original.card.status, 'answered');
  assert.deepEqual(original.card.answers?.[0].text, 'default');
});

test('P01S15C03: two released requests can both be ready when only one reply is needed', async () => {
  const { runs: [a, b] } = memberPage();
  const x = a.ask('b');
  const y = b.ask('a'), z = b.ask('a');
  y.ack(true);
  z.ack(true);
  a.reply(y.id, 'one');
  a.reply(z.id, 'two');
  const result = b.reply(x.id, 'ok');
  assert.equal(result.log[0].result.question_id, y.id);
  result.ack(true);
  x.ack(true);
  await Promise.resolve();
  assert.equal(b.inputs.length, 2);
  assert.ok(b.inputs[1].includes(z.id));
  assert.equal(y.card.status, 'answered');
  assert.equal(z.card.status, 'answered');
});

test('P01S15C03: a definite miss permits a new question only after exit; late is already read', async () => {
  const { runs: [a, b] } = memberPage();
  b.inbox.write = async () => 'missed';
  b.owner.background = [{ id: 'bg', status: 'running', startedAt: 1 }];
  const busy = a.ask('b');
  await Promise.resolve();
  assert.equal(busy.log[0].reason, 'busy');
  assert.equal(busy.log[0].retry, undefined);
  busy.ack(true);
  b.inbox.write = async () => 'late';
  const read = a.ask('b');
  await Promise.resolve();
  assert.equal(read.log.length, 0);
  b.reply(read.id, 'read once');
  assert.deepEqual(read.log[0].answer, ['read once']);
  read.ack(true);
  b.owner.background = [];
  b.inbox.write = async () => 'unconfirmed';
  const unknown = a.ask('b');
  await Promise.resolve();
  assert.equal(unknown.log[0].reason, 'unconfirmed');
  assert.equal(unknown.log[0].retry, undefined);
  unknown.ack(true);
  b.inbox.write = async () => 'missed';
  const missed = a.ask('b');
  await Promise.resolve();
  assert.equal(missed.log.length, 0);
  b.owner.status = 'done';
  b.close();
  assert.equal(missed.log.length, 1);
  assert.equal(missed.log[0].reason, 'missed');
  assert.match(missed.log[0].retry, /ask again once/i);
  assert.equal(a.owner.questions!.length, 4);
});

test('P01S15C03: accept a single string, explain invalid replies and allow correction', () => {
  const { runs: [a, b, c] } = memberPage();
  const x = a.ask('b', { options: ['A', 'B'] });
  assert.match(c.reply(x.id, 'A').log[0].error, /respondent/i);
  assert.match(b.call('reply_member', { question_id: x.id, answer: 'C' }).log[0].error, /option/i);
  assert.match(b.call('reply_member', { question_id: x.id, answer: 3 }).log[0].error, /string/i);
  assert.equal(x.log.length, 0);
  b.call('reply_member', { question_id: x.id, answer: 'B' });
  assert.deepEqual(x.log[0].answer, ['B']);
  assert.match(b.reply(x.id, 'A').log[0].error, /closed/i);
  x.ack(true);
  const y = a.ask('b');
  b.call('reply_member', { question_id: y.id, answer: '貓。' });
  assert.deepEqual(y.log[0].answer, ['貓。']);
});

test('P01S15C03: loss, missed input, failed receipts, reload and stop never replay a pending request', async () => {
  for (const why of ['unsupported', 'missed', 'unconfirmed', 'busy', 'failed', 'quota', 'unanswered', 'stopped'] as const) {
    const { runs: [a, b] } = memberPage();
    if (why === 'busy') delete b.inbox.write;
    if (why === 'unsupported') b.inbox.memberReady = Promise.resolve(false);
    if (why === 'missed' || why === 'unconfirmed') b.inbox.write = async () => why;
    const x = a.ask('b');
    await Promise.resolve();
    if (why === 'unsupported') assert.deepEqual(b.inputs, []);
    b.owner.status = why === 'unanswered' ? 'done' : why === 'stopped' ? 'stopped' : 'error';
    b.owner.outOfQuota = why === 'quota';
    b.close();
    assert.equal(x.log.length, 1);
    assert.equal(x.log[0].reason, why);
    x.ack(true);
    assert.equal(x.card.member?.failure, why);
    assert.equal(x.card.status, 'interrupted');
  }
  const { registry, runs: [a, b, c, d] } = memberPage();
  const x = a.ask('b'), y = b.ask('a'), z = c.ask('d');
  y.ack(true);
  const saved = structuredClone([a.owner, b.owner]);
  saved.forEach(interruptQuestions);
  assert.ok(saved.every((m) => m.questions![0].status === 'interrupted'));
  b.close();
  assert.equal(x.log.length, 1);
  assert.equal(z.log.length, 0);
  d.reply(z.id, 'done');
  z.ack(true);
  const open = c.ask('d'), pending = d.ask('c');
  registry.stop();
  assert.equal(open.card.status, 'interrupted');
  assert.equal(pending.card.status, 'interrupted');
  assert.equal(registry.answer(open.id, { cancel: true }), false);
  assert.equal(registry.answer(pending.id, { cancel: true }), false);
  assert.equal(open.log.length, 0);
  assert.equal(pending.log.length, 1);
  assert.equal(z.card.status, 'answered');
  assert.equal(y.card.status, 'interrupted');
  assert.ok(b.reply(x.id, 'late').log[0].error);
  assert.equal(registry.answer(y.id, { cancel: true }), false);
  assert.equal(y.log.length, 1);
});

function memberSession(autonomy: Autonomy = 'readonly', local = false) {
  const calls: { agent: AgentId; req: RunRequest; emit: (ev: AgentEvent) => void; finish(text?: string, error?: string, usage?: { input: number; output: number; cached: number }): void; inputs: string[] }[] = [];
  const limits: Partial<Record<AgentId, AgentLimits>> = {};
  let concurrent = 0, peak = 0;
  const adapter = (agent: AgentId): AgentAdapter => ({
    id: agent, detect: async () => ({ id: agent, installed: true }),
    run(req, _event, signal) {
      if (agent === 'codex') peak = Math.max(peak, ++concurrent);
      const inputs: string[] = [];
      if (req.inbox) req.inbox.write = async (text, taken) => { inputs.push(text); taken?.(false); return 'adopted'; };
      return new Promise((resolve) => {
        const finish = (text = 'ok', error?: string, usage?: { input: number; output: number; cached: number }) => {
          if (agent === 'codex') concurrent--;
          resolve({ ok: !error, text, error, usage, sessionId: req.sessionId ?? agent + '-session' });
        };
        calls.push({ agent, req, emit: _event, finish, inputs });
        signal.addEventListener('abort', () => finish('', 'stopped'), { once: true });
      });
    },
  });
  const adapters = { claude: adapter('claude'), codex: adapter('codex'), gemini: adapter('gemini') };
  if (local) Object.assign(adapters, { maid: { ...adapter('maid'), interactiveQuestions: true } });
  const session = new ChatSession('panel', { mode: 'auto', profile: 'balanced', autonomy, autopilot: false }, {
    adapters, router: new Router(() => config, adapters, () => tmpdir()),
    log: { info() {}, error() {} }, cwd: () => tmpdir(), available: () => Object.keys(adapters) as AgentId[], limits: () => limits,
    onLimits() {}, onExhausted() {}, onRunEnd() {}, maxIterations: () => 1, maxHandoffs: () => 2,
  }, { save: async () => {}, setLast: async () => {} } as any, () => {}, () => {}, () => {});
  const send = (text: string, priority = false) => session.run({ type: 'send', text, prefs: session.prefs, priority });
  const ask = (i: number, member = 'codex') => {
    const log: any[] = [];
    const ack = calls[i].req.memberTool!('ask_member', { member, question: 'Which?' }, (v) => !!log.push(v));
    return { log, ack };
  };
  return { adapters: adapters as Record<AgentId, AgentAdapter>, calls, limits, session, send, ask, peak: () => peak, conv: session.orch.conversation };
}

test('P01S15C03: idle work uses current page permissions and session, no relay or fallback on failure', async () => {
  for (const autonomy of ['readonly', 'auto', 'full'] as const) {
    const { session, calls, conv, send, ask, limits } = memberSession();
    conv.sessions.codex = { id: 'old-page-A', seen: 0 };
    const run = send('@claude work');
    session.setPrefs({ ...session.prefs, autonomy });
    const notReady = ask(0, 'gemini');
    assert.equal(notReady.log[0].reason, 'unsupported');
    limits.codex = { updatedAt: 0, exhausted: { until: Date.now() / 1000 + 1200, message: 'quota' } };
    assert.equal(ask(0).log[0].reason, 'quota');
    delete limits.codex;
    const q = ask(0);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].req.autonomy, autonomy);
    assert.equal(calls[1].req.sessionId, 'old-page-A');
    assert.equal(calls[0].req.autonomy, 'readonly');
    assert.ok(!calls[1].req.ephemeral);
    const fail = autonomy === 'full';
    calls[1].finish('@claude plain text', fail ? 'session not found' : undefined);
    await eventually(() => q.log.length > 0, 'wake completed');
    assert.equal(q.log[0].reason, fail ? 'failed' : 'unanswered');
    assert.equal(conv.messages.at(-1)!.incoming![0].id, q.log[0].question_id);
    calls[0].finish();
    await run;
    assert.equal(conv.sessions.codex!.id, 'old-page-A');
    assert.equal(calls.length, 2);
    assert.equal(session.queue.length, 0);
  }
});

test('P01S15C03: an explicit handoff waits for the woken work to exit', async () => {
  const { session, calls, conv, send, ask, peak } = memberSession();
  const run = send('@claude test');
  const q = ask(0);
  const answer = { question_id: conv.messages[1].questions![0].id, answer: ['ok'] };
  calls[1].req.memberTool!('reply_member', answer, () => true)(true);
  q.ack(true);
  calls[0].finish('@codex please check the patch');
  await run;
  assert.equal(calls.length, 2);
  assert.ok(session.queue[0]?.handoff);
  calls[1].finish();
  await eventually(() => calls.length === 3, 'handoff after the answer');
  assert.equal(calls[2].agent, 'codex');
  assert.equal(peak(), 1);
  calls[2].finish();
  await eventually(() => !session.orch.running, 'handoff finished');
  assert.equal(calls.length, 3);
});

test('P01S15C03: active receipt stays on the correct page and coexists with steer, queue, side and review', async () => {
  const { calls, conv, send, ask, session } = memberSession();
  const other = memberSession();
  const elsewhere = other.send('@codex B');
  const job = send('@claude @codex A');
  assert.deepEqual(calls.map((r) => r.agent), ['claude', 'codex']);
  session.setPrefs({ ...session.prefs, autonomy: 'full' });
  const question = ask(0);
  await send('@codex correction', true);
  await send('@claude next');
  await eventually(() => calls[1].inputs.length === 2, 'question and steer');
  assert.equal(calls[1].req.autonomy, 'readonly');
  assert.ok(calls[1].inputs[1].includes('correction'));
  assert.equal(session.queue.length, 1);
  assert.equal(question.log.length, 0);
  const id = conv.messages[1].questions![0].id;
  const answer = { question_id: id, answer: ['A'] };
  const wrong: any[] = [];
  other.calls[0].req.memberTool!('reply_member', answer, (r) => !!wrong.push(r));
  assert.ok(wrong[0].error);
  assert.equal(other.calls[0].inputs.length, 0);
  assert.equal(question.log.length, 0);
  calls[1].req.memberTool!('reply_member', answer, () => true)(true);
  assert.equal(question.log[0].answer[0], 'A');
  question.ack(true);
  calls[0].finish();
  calls[1].finish();
  other.calls[0].finish();
  await Promise.all([job, elsewhere]);
  await eventually(() => calls.length === 3, 'user queue');
  assert.ok(calls[2].req.prompt.includes('next'));
  const side = send('@codex aside', true);
  await eventually(() => calls.length === 4, 'side');
  assert.equal(calls[3].req.memberTool, undefined);
  assert.equal(calls[3].req.autonomy, 'readonly');
  calls[3].finish();
  await side;
  calls[2].finish();
  await eventually(() => !session.orch.running, 'idle');
  const review = session.orch.review(conv.messages[1].id, session.prefs);
  const reviewer = calls.at(-1)!;
  assert.equal(reviewer.req.autonomy, 'readonly');
  assert.equal(reviewer.req.memberTool, undefined);
  reviewer.finish();
  await review;
});

test('P01S15C03: a woken member reserves the only ready task until exit, failure or stop', async () => {
  for (const mode of ['exit', 'failure', 'stop', 'task-first']) {
    const { session, calls, conv, ask, peak } = memberSession();
    const tasks = [{ id: 'A', agent: 'claude', task: 'first' }, {
      id: 'B', agent: 'codex', task: 'second', dependsOn: mode === 'task-first' ? [] : ['A'],
    }];
    const plan = parsePlan('```team-plan\n' + JSON.stringify({ tasks }) + '\n```', (_, id) => id as AgentId)!;
    conv.messages.push({ id: 'goal', role: 'user', parts: [], status: 'done', createdAt: 1 },
      { id: 'plan', goal: 'goal', role: 'agent', agent: 'claude', parts: [], plan, status: 'done', createdAt: 2 });
    const run = session.orch.continueTeam('plan', session.prefs);
    const q = ask(0);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].inputs.length, mode === 'task-first' ? 1 : 0);
    if (mode === 'failure') calls[1].finish('', 'failed');
    else {
      calls[1].req.memberTool!('reply_member', { question_id: conv.messages[2].questions![0].id, answer: ['ok'] }, () => true)(true);
    }
    await eventually(() => q.log.length === 1, 'result');
    q.ack(true);
    calls[0].finish();
    await new Promise((r) => setImmediate(r));
    if (mode !== 'failure') {
      assert.equal(calls.length, 2);
      assert.equal(plan[1].status, mode === 'task-first' ? 'running' : 'pending');
      if (mode === 'stop') {
        await session.run({ type: 'stop' });
        await run;
        assert.equal(calls.length, 2);
        assert.equal(plan[1].status, 'stopped');
        continue;
      }
      calls[1].finish();
    }
    if (mode !== 'task-first') {
      await eventually(() => calls.length === 3, 'queued task resumed');
      assert.equal(calls[2].agent, 'codex');
      calls[2].finish();
    }
    const count = mode === 'task-first' ? 3 : 4;
    await eventually(() => calls.length === count, 'report');
    calls.at(-1)!.finish();
    await run;
    assert.equal(peak(), 1);
    assert.equal(plan[1].status, 'done');
    assert.equal(calls.length, count);
  }
});

test('P01S15C03: Claude binds both tools to its private SDK server and checks the tool receipt', () => {
  const results: boolean[] = [], called: string[] = [], lines: any[] = [];
  const cli = new ClaudeQuestions(() => assert.fail('wrong channel'), (name, _args, send) => {
    called.push(name);
    send({ status: 'test' });
    return (ok) => results.push(ok);
  });
  const args: string[] = [];
  cli.configure(args, true);
  const server = Object.keys(JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers)[0];
  cli.open({ write: (line) => !!lines.push(JSON.parse(line).response) });
  for (const name of ['ask_member', 'reply_member']) {
    const full = 'mcp__' + server + '__' + name;
    assert.ok(cli.isQuestionTool(full) && args.includes(full));
    const call = (id: string, s: string) => cli.handle({ type: 'control_request', request_id: id, request: {
      subtype: 'mcp_message', server_name: s, message: { id: 1, method: 'tools/call', params: {
        name, arguments: {}, _meta: { 'claudecode/toolUseId': name },
      } },
    } });
    call(name + '-wrong', 'another');
    assert.equal(lines.pop().subtype, 'error');
    call(name, server);
    assert.equal(lines.pop().request_id, name);
    call(name + '-repeat', server);
    assert.ok(lines.pop().response.mcp_response.result.isError);
    const receipt = (id: string) => cli.handle({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: id, is_error: name === 'ask_member' },
    ] } });
    receipt('wrong');
    assert.equal(results.length, called.length - 1);
    receipt(name);
  }
  assert.deepEqual(called, ['ask_member', 'reply_member']);
  assert.deepEqual(results, [false, true]);
});

test('P01S15C03: Codex checks the MCP method, arguments and receipt on the resumed thread', async (ctx) => {
  const ask = { member: 'claude', question: 'Which?' };
  const fake = fakeCodex({ threads: { OLD: [0, 0, 0] }, scripts: {
    pair: [{ ask, member: 'ask_member', early: true }, { ask, member: 'reply_member', bad: 'ack' },
      { ask, member: 'ask_member', bad: 'swap' }, { ask, member: 'ask_member', bad: 'args' }, { say: 'ok' }, { done: true }],
    solo: [{ say: 'ok' }, { done: true }],
  } });
  const codex = new CodexAdapter(() => fake.bin);
  ctx.after(() => codex.dispose());
  const invoked: string[] = [], received: boolean[] = [];
  const common: RunRequest = { cwd: fake.dir, prompt: 'pair', sessionId: 'OLD', autonomy: 'readonly', inbox: {},
    askUser: () => assert.fail('wrong tool') };
  const run = (req: RunRequest) => codex.run(req, () => {}, new AbortController().signal);
  await run({ ...common, memberTool(name, _args, send) {
    invoked.push(name);
    send({ status: 'answered' });
    return (ok) => received.push(ok);
  } });
  await run({ ...common, prompt: 'solo', inbox: {} });
  const log = fake.log();
  assert.deepEqual(invoked, ['ask_member', 'reply_member']);
  assert.deepEqual(received, [true, false]);
  assert.deepEqual(log.filter((m) => m.allowed).map((m) => m.allowed), [['ask_user', 'ask_member', 'reply_member'], ['ask_user']]);
  assert.deepEqual(log.filter((m) => m.turn).map((m) => m.text.includes('reply_member')), [true, false]);
  assert.deepEqual(log.filter((m) => m.received).map((m) => !!m.reply.result.isError), [false, false, true, true]);
  ctx.mock.method(CodexQuestions.prototype, 'config', async () => { throw new Error('unavailable'); });
  const inbox: RunInbox = {};
  const wake = await run({ ...common, inbox, answering: true, memberTool: () => assert.fail('no channel') });
  assert.equal(wake.ok, false);
  assert.equal(wake.sessionId, 'OLD');
  assert.equal(await inbox.memberReady, false);
  assert.equal(fake.log().filter((m) => m.turn).length, 2);

});

test('bridge draft: goes after the input exactly as typed, as its own paragraph (P01S11C03)', () => {
  const draft = 'Following `guide.md`, call Goose through the shell to: ';
  for (const text of ['', 'one line', 'trailing spaces   ', 'code:\n    indented\n', 'blank line after\n\n', '   ']) {
    const out = appendDraft(text, draft);
    assert.equal(out.slice(0, text.length), text, JSON.stringify(text));
    assert.ok(out.endsWith(draft));
  }
  assert.equal(appendDraft('', 'D'), 'D');
  assert.equal(appendDraft('a', 'D'), 'a\n\nD');
  assert.equal(appendDraft('a\n', 'D'), 'a\n\nD');
  assert.equal(appendDraft('a\n\n', 'D'), 'a\n\nD');
});

test('CLI detectors: inventory, EOF, definitions and list commands for every brand without dispatch', async (ctx) => {
  const root = mkdtempSync(join(tmpdir(), 'harness-detectors-'));
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'),
    workspace = join(root, 'project'),
    home = join(root, 'home');
  for (const dir of [bin, workspace, home]) mkdirSync(dir);
  const locations = { workspace, home, pathDirs: [workspace, bin, bin, '.'] };
  const signal = new AbortController().signal;
  const log = join(root, 'args.jsonl');
  function standIn(dir: string, name: string, body: string) {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(
      file,
      '#!/usr/bin/env node\n' +
        'process.stdin.resume();process.stdin.once("end",()=>{const args=process.argv.slice(2);' +
        'require("node:fs").appendFileSync(' +
        JSON.stringify(log) +
        ',JSON.stringify(args)+"\\n");' +
        body +
        '});',
    );
    chmodSync(file, 0o755);
    if (process.platform !== 'win32') return file;
    writeFileSync(file + '.cmd', '@node "%~dp0' + name + '" %*\r\n');
    return file + '.cmd';
  }
  assert.equal(DETECTORS.length, 19);
  for (const d of DETECTORS) {
    const expectedVersion = d.id === 'grok-build' ? 'version' : '--version';
    const script =
      'if(args[0]===' +
      JSON.stringify(expectedVersion) +
      ')console.log("v1.0");' +
      'else if(args.join(" ")==="recipe list --format json" || args.join(" ")==="config agents --json")console.log(JSON.stringify([{name:"tester",description:"public",prompt:"SECRET"}]));' +
      'else if(args.join(" ")==="agents")console.log("tester");else process.exitCode=77;';
    const executable = standIn(bin, d.names[0], script);
    standIn(workspace, d.names[0], 'process.exitCode=78;');
    const files = await findCliFiles(d, locations);
    assert.deepEqual(
      files.map(({ path, source }) => [path, source]),
      [[executable, 'path']],
      d.id,
    );
    assert.ok(await isWorkspaceFile(join(workspace, d.names[0]), workspace));
    assert.deepEqual(await probeCli(d, executable, signal), { version: 'v1.0' }, d.id);
    if (d.folders) {
      const ext = d.folders.extensions.at(-1)!;
      const source =
        ext === '.json'
          ? '{"name":"tester","description":"public","prompt":"SECRET"}'
          : ext === '.toml'
            ? 'name = "tester"\ndescription = "public"\n[prompt]\ndescription = "SECRET"'
            : '---\nname: tester\ndescription: public\n---\ndescription: SECRET';
      for (const [rootDir, dir, contents] of [
        [home, d.folders.user[0], source.replace('public', 'old')],
        [workspace, d.folders.project[0], source],
      ]) {
        mkdirSync(join(rootDir, dir), { recursive: true });
        writeFileSync(join(rootDir, dir, 'definition' + ext), contents);
      }
    }
    const found = await listCliEntries(d, executable, locations, signal);
    if (d.folders || d.id === 'cline' || d.id === 'goose') {
      assert.deepEqual(found.entries, [{ name: 'tester', description: 'public', kind: d.id === 'goose' ? 'recipe' : 'agent' }], d.id);
    } else if (d.id === 'agy') assert.deepEqual(found.entries, [{ name: 'tester', kind: 'agent' }]);
    else assert.deepEqual(found, { entries: [] }, d.id);
  }
  const calls: string[][] = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(calls.length, DETECTORS.length + 3, 'only versions and the three supported inventory commands ran');
  const claude = DETECTORS.find((d) => d.id === 'claude')!;
  const bundled = join(root, 'extension');
  const bundledFile = standIn(join(bundled, 'resources', 'native-binary'), 'claude', 'console.log("9.8.7");');
  const installs = await findCliFiles(claude, { ...locations, bundled, saved: [bundledFile] });
  assert.deepEqual(installs.map(f => f.source), ['path', 'extension']);
  assert.deepEqual(await probeCli(claude, installs[1].path, signal), { version: '9.8.7' });
  if (process.platform === 'win32') {
    const linked = join(bin, 'linked.cmd');
    writeFileSync(linked, '@node "' + join(workspace, 'claude') + '" %*');
    assert.equal(await isWorkspaceFile(linked, workspace), true);
  }
  const d = DETECTORS.find((d) => d.id === 'copilot-cli')!;
  const shim = standIn(join(root, 'launcher'), 'copilot', 'console.error("GitHub Copilot CLI was not found");process.exitCode=127;');
  assert.ok('launcher' in (await probeCli(d, shim, signal)));
  const bad = standIn(join(root, 'error'), 'copilot', 'console.error("another error");process.exitCode=127;');
  assert.ok(!('launcher' in (await probeCli(d, bad, signal))));
  const goose = DETECTORS.find((d) => d.id === 'goose')!;
  const second = standIn(join(root, 'other'), 'goose', 'console.log("invalid list");');
  const two = await findCliFiles(goose, { ...locations, saved: [second] });
  assert.deepEqual(
    two.map((f) => f.source),
    ['path', 'saved'],
  );
  assert.ok((await listCliEntries(goose, second, locations, signal)).error);
  const slow = standIn(join(root, 'slow'), 'goose', 'setInterval(()=>{},1000);');
  assert.deepEqual(await listCliEntries(goose, slow, locations, signal, 250), { entries: [], error: t().detectors.timeout });
  const ac = new AbortController();
  const pending = probeCli(goose, slow, ac.signal);
  ac.abort();
  assert.deepEqual(await pending, { error: t().addMember.cancel });
});

test('P01S15C04: only waiting for the user pauses both budgets; replies never give back the first 22s', (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const tick = (ms: number) => ctx.mock.timers.tick(ms);
  for (const last of ['answer', 'cancel', 'stop', 'disconnect', 'idle']) {
    const timeouts: string[] = [];
    const clocks = new OpenCodeTimers(10, 30, (reason) => timeouts.push(reason), () => Date.now());
    clocks.event();
    tick(8000); clocks.event();
    tick(8000); clocks.event();
    tick(6000);
    if (last !== 'idle') clocks.event();
    clocks.hold('q0');
    clocks.hold('q1');
    const other = new OpenCodeTimers(10, 30, (why) => timeouts.push('peer ' + why), () => Date.now());
    other.event();
    tick(10000);
    other.close();
    clocks.hold('q0');
    clocks.release('q0');
    tick(50000);
    assert.deepEqual(timeouts, ['peer idle']);
    if (last === 'stop' || last === 'disconnect') {
      clocks.close();
      clocks.release('q1'); clocks.event(); tick(60000);
      assert.equal(timeouts.length, 1);
      continue;
    }
    clocks.release('q1');
    tick(last === 'idle' ? 3999 : 7999);
    assert.equal(timeouts.length, 1);
    tick(1);
    clocks.close();
    assert.deepEqual(timeouts, ['peer idle', last === 'idle' ? 'idle' : 'max']);
  }
});

test('P01S15C04: native form binds the active message, tool and session, preserving single and multi values', () => {
  const options = [{ label: 'Ruby', value: 'R' }, { label: 'Blue', value: 'B' }];
  const form = { sessionID: 'A', id: 'frm_1', metadata: { kind: 'question', tool: { messageID: 'm', id: 'c' } },
    fields: [{ key: 'q0', type: 'string', title: 'Color', options, custom: false },
      { key: 'q1', type: 'multiselect', title: 'All', options, custom: true }] };
  const msg = { id: 'm', content: [{ id: 'c', type: 'tool', name: 'question', state: { status: 'running' } }] };
  assert.equal(openCodeForm(form, 'B', msg), undefined);
  assert.equal(openCodeForm(form, 'A', { ...msg, id: 'other' }), undefined);
  assert.equal(openCodeForm(form, 'A', { ...msg, content: [{ ...msg.content[0], name: 'plugin_question' }] }), undefined);
  assert.equal(openCodeForm({ ...form, fields: [{ ...form.fields[0], format: 'password' }] }, 'A', msg), undefined);
  const { questions, answer } = openCodeForm(form, 'A', msg)!;
  assert.equal(questions[0].allowOther, false);
  assert.equal(questions[1].multiple, true);
  assert.deepEqual(answer({ answers: { 0: { options: ['1'] }, 1: { options: ['0', '1'], text: 'green' } } }),
    { answer: { q0: 'B', q1: ['R', 'B', 'green'] } });
  assert.equal(answer({ cancel: true }), undefined);
});

test('P01S15C04: a private MCP receipt requires the exact active tool and arguments, not another plugin', async () => {
  const calls: unknown[] = [];
  const bridge = new OpenCodeMembers((name, args, send) => {
    calls.push([name, args]);
    send({ ok: true });
    return (ok) => calls.push(ok);
  });
  const config = await bridge.listen() as any;
  try {
    const url = config.servers[bridge.name].url;
    const resumed = new OpenCodeMembers(() => () => {});
    try {
      const next = await resumed.listen() as any;
      assert.deepEqual(resumed.names, bridge.names);
      assert.notEqual(new URL(next.servers[resumed.name].url).pathname, new URL(url).pathname);
    } finally { resumed.close(); }
    const rpc = (url: string, id: number, method: string, params = {}) => fetch(url, {
      method: 'POST', body: JSON.stringify({ id, method, params, jsonrpc: '2.0' }),
    });
    assert.equal((await rpc(url + 'bad', 1, 'tools/list')).status, 405);
    const input = { member: 'claude', question: 'Which?' };
    const wait = rpc(url, 2, 'tools/call', { name: 'ask_member', arguments: input });
    await rpc(url, 3, 'tools/list');
    const tool = { id: 'c', name: bridge.names[0], state: { status: 'running', input } };
    bridge.observe('m', { ...tool, name: 'other_ask_member' });
    bridge.observe('m', { ...tool, state: { status: 'running', input: {} } });
    assert.deepEqual(calls, []);
    await eventually(() => { bridge.observe('m', tool); return !!calls.length; }, 'matched private tool');
    assert.ok((await wait).ok);
    bridge.observe('m', tool);
    const receipt = { ...tool, state: { status: 'completed' } };
    bridge.observe('elsewhere', receipt);
    assert.deepEqual(calls, [['ask_member', input]]);
    bridge.observe('m', receipt);
    bridge.observe('m', receipt);
    assert.deepEqual(calls, [['ask_member', input], true]);
  } finally { bridge.close(); }
});

test('P01S15C04: private service keeps the original thread and exact allowlist; no silent replay or cross-page replies', async (ctx) => {
  const holds = ctx.mock.method(OpenCodeTimers.prototype, 'hold');
  const releases = ctx.mock.method(OpenCodeTimers.prototype, 'release');
  const dir = mkdtempSync(join(tmpdir(), 'oc-forms-'));
  ctx.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'cli');
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs'), http = require('node:http');
const args = process.argv.slice(2), action = args[0], name = args[1];
const log = x => fs.appendFileSync('trace', JSON.stringify(x)+'\\n');
const mode = fs.readFileSync('mode','utf8');
const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
log({action, name, cfg, home:process.env.OPENCODE_CONFIG_DIR, limited:process.env.OPENCODE_DISABLE_PROJECT_CONFIG});
if (action === 'debug') return console.log(mode === 'no-list' ? '[]' : '[{"id":"maid"},{"id":"other"}]');
if (action === 'session') return console.log('{}');
if (action === 'run') {
  if (mode.startsWith('no-service')) log({stdin:fs.readFileSync(0,'utf8'),args});
  return console.log(JSON.stringify({type:'text',part:{text:'plain'}}));
}
if (action !== 'serve' || mode === 'legacy' || mode.startsWith('no-service')) process.exit(1);
const id='ses_'+mode;
let started=false, done=false, cancelled=false, permission=false;
const server=http.createServer(async (req,res)=>{
  let raw=''; for await (const chunk of req) raw+=chunk;
  const body=raw?JSON.parse(raw):null;
  if(!req.headers.authorization){res.writeHead(mode==='untrusted'?200:401).end();return}
  const path=req.url.split('?')[0].slice(5);
  const send=data=>res.end(JSON.stringify({data}));
  const data={id,agent:'maid',model:{providerID:'lmstudio',id:'qwen'},location:{directory:mode==='wrong-dir'?'..':process.cwd()}};
  if(path==='agent')return send([{id:'maid'},{id:'other'}]);
  if(path==='mcp')return send([{name:Object.keys(cfg.mcp.servers)[0],status:{status:'connected'}}]);
  if(path==='session'){log({title:body.title});return send(data)}
  if(path==='session/'+id)return send(data);
  if(!path.startsWith('session/'+id+'/'))return res.writeHead(404).end();
  const url=path.slice(('session/'+id+'/').length);
  if(url==='prompt'){
    log({input:body.text,delivery:body.delivery});
    if(cancelled) { cancelled=false; done=true; }
    started=true;
    if(mode.startsWith('text')) done=true;
    if(mode==='text-lost') return process.exit(2);
    return send({id:'input',sessionID:mode==='text-other'?'wrong':id,type:'user'});
  }
  if(url==='permission')return send(permission?[]:[{id:'ask',sessionID:id},{id:'foreign',sessionID:'another'}]);
  if(url.startsWith('permission/')){
    permission=true;
    log({permission:url,decision:body.decision});
    return res.writeHead(204).end();
  }
  if(url==='message'){
    const msg={type:'assistant',id:'ask',time:{},content:[{type:'tool',name:'question',id:'c',state:{status:'running'}}]};
    if(mode==='stop'||mode==='A') {
      msg.time.streamed=1;
      msg.content.unshift({type:'text',text:'Before tool'});
    }
    const end={type:'idle',outcome:cancelled?'interrupted':'succeeded'};
    const input={type:'user',id:'input'};
    const result={type:'assistant',id:'result',time:{completed:10},content:[{type:'text',text:'OK-'+mode}]};
    if(cancelled)return send([end,input]);
    if(done && mode==='A') { msg.time.completed=2; msg.content[1].state.status='completed'; return send([end,result,msg,input]); }
    return send(done?[end,result,input]:[msg,input]);
  }
  if(url==='form' && started && mode==='drop') setTimeout(() => process.exit(3), 250);
  if(url==='form')return send((!started && mode!=='stale')||done?[]:[{id:'frm_1',sessionID:id,
    metadata:{kind:'question',tool:{messageID:'ask',id:'c'}},fields:[{key:'q0',type:'string',title:mode}]}]);
  if(url.startsWith('form/')){
    log({url,body,method:req.method});
    if(mode==='lost')return process.exit(2);
    cancelled=req.method==='DELETE';
    done=!cancelled;
    return res.writeHead(204).end();
  }
  res.writeHead(404).end();
});
server.listen(0,'127.0.0.1',()=>{
  console.log('server password private');
  console.log('server listening on http://127.0.0.1:'+server.address().port);
});
`);
  chmodSync(bin, 0o755);
  if (process.platform === 'win32') writeFileSync(bin + '.cmd', '@node "%~dp0cli" %*\r\n');
  const start = (name: string, override: Partial<RunRequest> = {}) => {
    const cwd = join(dir, name);
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'mode'), name);
    const ac = new AbortController();
    ctx.after(() => ac.abort());
    const trace = () => readFileSync(join(cwd, 'trace'), 'utf8').trim().split('\n').map((x) => JSON.parse(x));
    const oc = new OpenCodeAdapter('maid', () => ({ path: bin, home: dir, cliAgents: { readonly: 'maid' }, maxSeconds: 12 }));
    const inbox: RunInbox = {};
    const cards: string[] = [], receipts: boolean[] = [];
    let respond: (reply: QuestionReply) => boolean = () => false;
    const result = oc.run({ prompt: 'test', cwd, sessionId: 'ses_' + name, model: 'lmstudio/qwen', autonomy: 'readonly',
      inbox, memberTool: () => () => {}, askUser: (questions, send) => {
        cards.push(questions[0].prompt);
        if (['once', 'untrusted', 'wrong-dir', 'stale'].includes(name)) queueMicrotask(() => ac.abort());
        respond = send;
        return (ok) => receipts.push(ok);
      }, ...override }, () => {}, ac.signal);
    return { cards, receipts, result, trace, ac, inbox, reply: (v: QuestionReply) => respond(v) };
  };
  const a = start('A'), b = start('B');
  await eventually(() => a.cards.length === 1 && b.cards.length === 1, 'two live cards');
  assert.deepEqual(a.cards, ['A']);
  assert.deepEqual(b.cards, ['B']);
  assert.equal(holds.mock.callCount(), 2);
  assert.equal(releases.mock.callCount(), 0);
  assert.equal(await a.inbox.writeMember!('only A'), 'adopted');
  assert.equal(a.inbox.write, undefined);
  assert.ok(b.reply({ cancel: true }));
  assert.equal((await b.result).text, 'OK-B');
  assert.deepEqual(b.receipts, [true]);
  assert.deepEqual(a.receipts, []);
  assert.ok(a.reply({ answers: { 0: { options: [], text: 'green' } } }));
  assert.equal((await a.result).text, 'Before tool\n\nOK-A');
  assert.equal(releases.mock.callCount(), 2);
  assert.deepEqual(a.trace().filter((x) => x.permission), [{ permission: 'permission/ask/reply', decision: 'reject' }]);
  assert.deepEqual(a.receipts, [true]);
  assert.deepEqual(a.cards, ['A']);
  assert.deepEqual(a.trace().filter((x) => x.body).map((x) => x.body), [{ answer: { q0: 'green' } }]);
  assert.equal(b.trace().filter((x) => x.method === 'DELETE').length, 1);
  const sent = b.trace().filter((x) => x.input);
  assert.equal(sent.length, 2);
  assert.match(sent[1].input, /user cancelled the question/);
  assert.deepEqual(a.trace().filter((x) => x.delivery).map((x) => x.delivery), ['steer', 'steer']);
  assert.equal(a.inbox.writeMember, undefined);
  const serve = a.trace().find((x) => x.action === 'serve');
  assert.equal(serve.home, dir);
  assert.equal(serve.limited, '1');
  const cfg = serve.cfg, key = Object.keys(cfg.mcp.servers)[0];
  assert.deepEqual(cfg.permissions.filter((x: any) => x.effect === 'allow' && x.action !== 'external_directory')
    .map((x: any) => x.action), ['read', 'glob', 'grep', 'question', key + '_ask_member', key + '_reply_member']);
  for (const agent of ['maid', 'other']) assert.deepEqual(cfg.agents[agent].permissions, cfg.permissions);
  const lost = start('lost'), stopped = start('stop');
  await eventually(() => lost.cards.length === 1 && stopped.cards.length === 1, 'stop and disconnect');
  stopped.ac.abort();
  const interrupted = await stopped.result;
  assert.equal(interrupted.error, t().cli.stopped);
  assert.equal(interrupted.text, 'Before tool');
  assert.equal(stopped.reply({ cancel: true }), false);
  assert.ok(lost.reply({ cancel: true }));
  const failure = await lost.result;
  assert.equal(failure.ok, false);
  assert.equal(failure.sessionLost, false);
  assert.deepEqual(lost.receipts, [false]);
  assert.equal(lost.trace().filter((x) => x.input || x.action === 'run').length, 1);
  const dropped = start('drop');
  const disconnected = await dropped.result;
  assert.equal(disconnected.ok, false);
  assert.equal(disconnected.sessionLost, false);
  assert.deepEqual(dropped.cards, ['drop']);
  assert.deepEqual(dropped.receipts, [false]);
  assert.equal(dropped.reply({ cancel: true }), false);
  assert.equal(dropped.trace().filter((x) => x.input || x.action === 'run').length, 1);
  const fresh = start('fresh', { sessionId: undefined, sessionTitle: 'Local chat' });
  await eventually(() => fresh.cards.length === 1, 'new session');
  assert.ok(fresh.reply({ answers: { 0: { options: [], text: 'blue' } } }));
  assert.equal((await fresh.result).sessionId, 'ses_fresh');
  assert.deepEqual(fresh.trace().filter((x) => x.title), [{ title: 'Local chat' }]);
  assert.equal(a.trace().filter((x) => x.title).length, 0);
  const legacy = start('legacy'), missing = start('no-list');
  const plain = await legacy.result;
  assert.equal(plain.text, 'plain');
  assert.equal(plain.notice, t().question.opencodeUnavailable);
  assert.deepEqual(legacy.cards, []);
  assert.equal(await legacy.inbox.memberReady, false);
  assert.equal((await missing.result).ok, false);
  assert.deepEqual(missing.trace().map((x) => x.action), ['debug']);
  for (const mode of ['untrusted', 'wrong-dir', 'stale']) {
    const other = start(mode);
    const outcome = await other.result;
    assert.deepEqual(other.cards, []);
    assert.equal(outcome.notice, t().question.opencodeUnavailable);
    assert.equal(outcome.text, 'plain');
    assert.equal(other.trace().filter((x) => x.input).length, 0);
  }
  for (const role of ['fresh', 'first', 'answer', 'stale']) {
    const name = 'no-service-' + role;
    const initial = role === 'first' || role === 'fresh';
    const turn = start(name, { askUser: undefined, memberTool: undefined, prompt: 'private data',
      sessionId: role === 'fresh' ? undefined : 'ses_' + name,
      textTurn: () => role !== 'stale', textFallback: role === 'answer' ? undefined : 'hello' });
    const result = await turn.result;
    const calls = turn.trace();
    assert.equal(calls.filter((c) => c.action === 'serve').length, 1);
    assert.equal(result.ok, initial, role);
    assert.equal(calls.filter((c) => c.action === 'run').length, initial ? 1 : 0);
    if (initial) {
      assert.equal(result.text, 'plain');
      assert.equal(result.notice, t().question.opencodeUnavailable);
      const plain = calls.find((c) => c.stdin);
      assert.equal(plain.stdin, 'hello');
      if (role === 'fresh') {
        assert.ok(!plain.args.includes('--session'));
        assert.match(plain.args[plain.args.indexOf('--title') + 1], /^Harness /);
      } else {
        assert.equal(plain.args[plain.args.indexOf('--session') + 1], 'ses_' + name);
        assert.ok(!plain.args.includes('--title'));
      }
    } else assert.equal(result.error, t().question.localUnavailable);
  }
  // A text-only turn has no native forms or MCP server, and must not fall back to a new session.
  for (const mode of ['text', 'text-lost', 'text-other', 'text-stale']) {
    const turn = start(mode, { askUser: undefined, memberTool: undefined, autonomy: 'full', textTurn: () => mode !== 'text-stale' });
    const result = await turn.result;
    assert.equal(result.ok, mode === 'text', mode);
    const calls = turn.trace();
    const server = calls.find((x) => x.action === 'serve');
    assert.ok(server, mode);
    assert.ok(!server.cfg.mcp);
    assert.ok(server.cfg.permissions.some((x: any) => x.action === 'question' && x.effect === 'deny'));
    assert.ok(!calls.some((x) => x.action === 'run' || x.title));
    assert.deepEqual(calls.filter((x) => x.input).map((x) => x.input), mode === 'text-stale' ? [] : ['test']);
  }
  const once = start('once', { ephemeral: true });
  assert.equal((await once.result).text, 'plain');
  assert.ok(!once.trace().some((x) => x.action === 'serve'));
  assert.ok(!once.trace().find((x) => x.action === 'run').cfg.mcp);
});

test('P01S15C04: an OpenCode teammate can be woken or reached on its existing work without enabling general steering', async (ctx) => {
  registerMembers([{ id: 'maid', label: 'Maid' }], mentionTaken);
  ctx.after(() => registerMembers([]));
  for (const busy of [true, false]) {
    const { calls, conv, send, ask } = memberSession('readonly', true);
    conv.sessions.maid = { id: 'maid-old', seen: 0 };
    const run = send(busy ? '@claude @maid hello' : '@claude hello');
    assert.equal(calls.length, busy ? 2 : 1);
    const inbox = calls[1]?.req.inbox;
    if (inbox) {
      inbox.writeMember = inbox.write;
      delete inbox.write;
    }
    const request = ask(0, 'maid');
    assert.deepEqual(calls.map((call) => call.agent), ['claude', 'maid']);
    assert.match(calls[0].req.prompt, /maid \(Maid\)/);
    const maid = calls[1];
    assert.equal(maid.req.sessionId, 'maid-old');
    assert.equal(maid.req.autonomy, 'readonly');
    assert.ok(maid.req.askUser);
    if (busy) await eventually(() => maid.inputs.length === 1, 'direct question');
    const question_id = conv.messages.find((m) => m.agent === 'claude')!.questions![0].id;
    assert.ok((busy ? maid.inputs[0] : maid.req.prompt).includes(question_id));
    maid.req.memberTool!('reply_member', { question_id, answer: 'one' }, () => true)(true);
    assert.deepEqual(request.log[0].answer, ['one']);
    request.ack(true);
    maid.finish();
    calls[0].finish();
    await run;
    assert.equal(calls.length, 2);
  }
});

test('P01S15C05: only an opted-in, complete, successful text turn can create a card', async (ctx) => {
  registerMembers([{ id: 'maid', label: 'Maid' }], mentionTaken);
  ctx.after(() => registerMembers([]));
  const seen = new Set<string>();
  for (const mode of ['plain', 'mixed', 'unknown', 'wrong', 'missing', 'duplicate', 'flags', 'secret', 'tool', 'error', 'native', 'phone', 'none', 'multiple', 'valid']) {
    const { session, conv, adapters, calls } = memberSession('readonly', true);
    Object.assign(adapters.maid, { interactiveQuestions: mode === 'native', textQuestions: mode !== 'none' });
    const run = session.run({ type: 'send', text: '@maid start', prefs: session.prefs }, mode === 'phone');
    const c = calls[0];
    const request = /"request":"([^"]+)"/.exec(c.req.prompt)?.[1];
    const eligible = !['native', 'phone', 'none'].includes(mode);
    assert.equal(!!request, eligible, mode);
    if (request) {
      assert.ok(!seen.has(request));
      seen.add(request);
      assert.equal(c.req.memberTool, undefined);
    }
    const q = JSON.stringify({ type: 'ask_user', request: mode === 'wrong' ? 'old' : request, version: mode === 'unknown' ? 2 : 1,
      question: mode === 'missing' ? undefined : 'Which?', options: ['A', mode === 'duplicate' ? 'A' : 'B'],
      multiple: mode === 'flags' ? 1 : true, allowOther: false, ...(mode === 'secret' && { secret: true }) });
    const text = mode === 'plain' ? 'Which?' : mode === 'mixed' ? q + '\n' + q : mode === 'tool' ? 'Done' : q;
    if (mode === 'tool') c.emit({ kind: 'tool', id: 't', name: 'Read', detail: q });
    c.emit({ kind: 'session', id: 'maid-session' });
    c.emit({ kind: 'text', delta: text.slice(0, 3) });
    c.emit({ kind: 'text', delta: text.slice(3) });
    const msg = conv.messages.at(-1)!;
    assert.equal(msg.questions, undefined);
    if (mode === 'valid') assert.equal(messageText(msg), '');
    c.finish(text, mode === 'error' ? 'failed' : undefined);
    if (mode === 'valid' || mode === 'multiple') {
      await eventually(() => !!msg.questions, 'card after process exit');
      assert.equal(conv.sessions.maid?.id, 'maid-session');
      assert.equal(msg.questions!.length, 1);
      const card = msg.questions![0];
      assert.ok(card.questions[0].multiple);
      assert.equal(card.questions[0].allowOther, false);
      assert.equal(messageText(msg), '');
      session.orch.questions.answer(card.id, { answers: { 0: { options: [], text: 'no' } } });
      assert.equal(card.status, 'waiting');
      if (mode === 'multiple') {
        session.orch.questions.answer(card.id, { answers: { 0: { options: ['1', '0'] } } });
        await eventually(() => calls.length === 2, 'multiple selections on a new session');
        assert.equal(calls[1].req.sessionId, 'maid-session');
        assert.deepEqual(JSON.parse(calls[1].req.prompt).answer, ['B', 'A']);
        calls[1].emit({ kind: 'session', id: 'maid-session' });
        calls[1].finish('B, A');
        await run;
        assert.equal(card.status, 'answered');
        assert.equal(calls.length, 2);
        continue;
      }
      await session.run({ type: 'stop' });
    }
    if (mode !== 'valid') {
      await eventually(() => !!msg.questions || msg.status !== 'streaming', mode);
      assert.equal(msg.questions, undefined, mode);
      assert.equal(messageText(msg), text, mode);
    }
    await run;
    assert.equal(calls.length, 1, mode);
  }
});

test('P01S15C05: answer or cancel precedes the queue, exact session receipt, stop and stale answers never replay', async (ctx) => {
  registerMembers([{ id: 'maid', label: 'Maid' }], mentionTaken);
  ctx.after(() => registerMembers([]));
  for (const mode of ['answer', 'cancel', 'withdraw', 'stop', 'reload', 'disabled', 'changed', 'missing', 'lost', 'foreign', 'quota', 'accepted-quota']) {
    const { session, conv, adapters, calls, send } = memberSession('readonly', true);
    Object.assign(adapters.maid, { interactiveQuestions: false, textQuestions: true });
    conv.sessions.maid = { id: 'origin', seen: -1 };
    const run = send('@maid first');
    const c = calls[0];
    const request = /"request":"([^"]+)"/.exec(c.req.prompt)?.[1];
    assert.ok(request);
    const text = JSON.stringify({ type: 'ask_user', version: 1, request, question: 'Code?' });
    c.emit({ kind: 'session', id: 'origin' });
    c.emit({ kind: 'text', delta: text });
    c.finish(text);
    const msg = conv.messages.at(-1)!;
    await eventually(() => !!msg.questions, 'waiting for user');
    const card = msg.questions![0];
    const value = '@claude /compact';
    const reply: QuestionReply = mode === 'cancel' ? { cancel: true } : { answers: { 0: { options: [], text: value } } };
    const queued = ['answer', 'cancel', 'stop', 'withdraw'].includes(mode);
    if (queued) {
      await send('@maid third');
      assert.equal(session.queue.length, 1);
      if (mode === 'withdraw') await session.run({ type: 'unqueue', id: session.queue[0].id });
    }
    assert.ok(waitingForUser(conv));
    memberSession().session.orch.questions.answer(card.id, reply);
    assert.equal(card.status, 'waiting');
    assert.equal(calls.length, 1);
    session.setPrefs({ ...session.prefs, autonomy: 'full' });
    if (mode === 'stop') await session.run({ type: 'stop' });
    if (mode === 'reload') session.orch.load(structuredClone(conv));
    if (mode === 'disabled') delete adapters.maid;
    if (mode === 'changed') conv.sessions.maid = { id: 'new', seen: 1 };
    session.orch.questions.answer(card.id, reply);
    session.orch.questions.answer(card.id, reply);
    if (['stop', 'reload', 'disabled', 'changed'].includes(mode)) {
      await eventually(() => calls.length !== 1 || card.status !== 'sending', mode);
      assert.equal(calls.length, 1, mode);
      await run;
      assert.equal(card.status, 'interrupted');
      if (mode === 'reload') assert.equal(session.orch.conversation.messages.at(-1)!.questions![0].status, 'interrupted');
      if (mode === 'changed') assert.equal(conv.sessions.maid!.id, 'new');
      continue;
    }
    await eventually(() => calls.length === 2, 'answer continuation');
    const second = calls[1];
    assert.equal(card.status, 'sending');
    assert.equal(second.agent, 'maid');
    assert.equal(second.req.sessionId, 'origin');
    assert.equal(second.req.autonomy, 'readonly');
    assert.equal(second.req.systemPrompt, undefined);
    const data = JSON.parse(second.req.prompt);
    assert.equal(data.request, request);
    assert.deepEqual(data.answer, mode === 'cancel' ? null : [value]);
    const failed = ['lost', 'missing', 'foreign', 'quota'].includes(mode);
    if (!failed || mode === 'foreign') second.emit({ kind: 'session', id: mode === 'foreign' ? 'other' : 'origin' });
    if (!failed) assert.equal(card.status, mode === 'cancel' ? 'cancelled' : 'answered');
    second.finish(failed ? '' : value, mode === 'missing' ? 'session not found' : mode.endsWith('quota') ? 'quota exceeded, try again later' : failed ? 'disconnected' : undefined);
    if (mode === 'accepted-quota') {
      await eventually(() => msg.status === 'error', 'quota after receipt');
      assert.equal(msg.outOfQuota, true);
      assert.equal(card.status, 'answered');
    }
    let ended = false;
    void run.then(() => { ended = true; });
    await eventually(() => ended || calls.length > 2, mode);
    assert.ok(!calls.some((call) => call.agent !== 'maid'), mode);
    await run;
    if (failed) assert.equal(card.status, 'interrupted');
    assert.equal(conv.sessions.maid!.id, 'origin');
    const third = mode === 'answer' || mode === 'cancel';
    if (third) {
      await eventually(() => calls.length >= 3, 'ordinary send after original work');
      assert.equal(calls[2].agent, 'maid');
      assert.match(calls[2].req.prompt, /third/);
      assert.equal(calls[2].req.sessionId, 'origin');
      calls[2].finish();
    }
    assert.equal(calls.length, third ? 3 : 2, mode);
  }
});

test('P01S15C05: two questions stay on one job with distinct receipts and summed usage', async (ctx) => {
  registerMembers([{ id: 'maid', label: 'Maid' }], mentionTaken);
  ctx.after(() => registerMembers([]));
  const { session, conv, calls, send, adapters } = memberSession('readonly', true);
  Object.assign(adapters.maid, { interactiveQuestions: false, textQuestions: true });
  const run = send('@maid first ask A then B');
  const msg = conv.messages.at(-1)!;
  let request = /"request":"([^"]+)"/.exec(calls[0].req.prompt)![1];
  const sessionId = 'maid-session';
  const usage = { input: 9, output: 3, cached: 2 };
  assert.ok(calls[0].req.textFallback?.includes('first ask A'));
  assert.ok(!calls[0].req.textFallback?.includes(request));
  for (let i = 0; i < 2; i++) {
    const c = calls[i];
    c.emit({ kind: 'session', id: sessionId });
    const text = JSON.stringify({ type: 'ask_user', version: 1, request, question: 'AB'[i] });
    c.emit({ kind: 'text', delta: text });
    c.finish(text, undefined, usage);
    await eventually(() => msg.questions?.length === i + 1 || msg.status !== 'streaming', 'next card');
    assert.equal(msg.questions?.length, i + 1);
    assert.equal(messageText(msg), '');
    const card = msg.questions![i];
    const answer = { answers: { 0: { options: [], text: 'answer' + i } } };
    session.orch.questions.answer(card.id, answer);
    session.orch.questions.answer(msg.questions![0].id, answer);
    await eventually(() => calls.length === i + 2, 'one continuation per card');
    const follow = calls[i + 1].req;
    assert.equal(follow.sessionId, sessionId);
    assert.equal(follow.textFallback, undefined);
    const data = JSON.parse(follow.prompt);
    assert.equal(data.request, request);
    assert.deepEqual(data.answer, ['answer' + i]);
    assert.ok(data.nextQuestion?.request && data.nextQuestion.request !== request);
    request = data.nextQuestion.request;
  }
  calls[2].emit({ kind: 'session', id: sessionId });
  calls[2].emit({ kind: 'usage', usage });
  assert.deepEqual(msg.usage, { input: 27, output: 9, cached: 6 });
  calls[2].finish('Done', undefined, usage);
  await run;
  assert.equal(calls.length, 3);
  assert.deepEqual(msg.questions!.map((q) => q.status), ['answered', 'answered']);
  assert.equal(messageText(msg), 'Done');
  assert.deepEqual(msg.usage, { input: 27, output: 9, cached: 6 });
});

test('P01S15C05: automatic routing never assigns an accepted answer to a substitute on quota', async (ctx) => {
  registerMembers([{ id: 'maid', label: 'Maid', autoPick: true }], mentionTaken);
  ctx.after(() => registerMembers([]));
  ctx.mock.method(Router.prototype, 'route', async function (this: Router, text: string, context: Parameters<Router['route']>[1]) {
    return { route: this.forAgent('maid', text, context), team: false };
  });
  const { session, conv, calls, send, adapters } = memberSession('readonly', true);
  Object.assign(adapters.maid, { interactiveQuestions: false, textQuestions: true });
  const run = send('ask me');
  await eventually(() => calls.length === 1, 'automatic dispatch');
  const request = /"request":"([^"]+)"/.exec(calls[0].req.prompt)![1];
  const text = JSON.stringify({ type: 'ask_user', version: 1, request, question: 'Which?' });
  calls[0].emit({ kind: 'session', id: 'maid-session' });
  calls[0].emit({ kind: 'text', delta: text });
  calls[0].finish(text);
  const msg = conv.messages.at(-1)!;
  await eventually(() => !!msg.questions, 'pending');
  session.orch.questions.answer(msg.questions![0].id, { answers: { 0: { options: [], text: 'blue' } } });
  await eventually(() => calls.length === 2, 'continuation');
  calls[1].emit({ kind: 'session', id: 'maid-session' });
  calls[1].finish('', 'quota exceeded');
  let done = false;
  void run.then(() => { done = true; });
  await eventually(() => done || calls.length > 2, 'no automatic failover');
  assert.equal(calls.length, 2);
  await run;
  assert.equal(msg.outOfQuota, true);
  assert.equal(msg.questions![0].status, 'answered');
});

test('P01S15C07: one radio and a note are a single answer, including a note matching a label', () => {
  const owner: ChatMessage = { id: 'work', role: 'agent', status: 'streaming', createdAt: 0, parts: [] };
  const registry = new Questions(() => {});
  const replies: QuestionReply[] = [];
  const finish = registry.forRun(owner, new AbortController().signal)([
    { id: 'x', prompt: 'Choice?', multiple: false, allowOther: true, options: [{ id: 'x1', label: 'Unit' }, { id: 'x2', label: 'Full' }] },
  ], (r) => { replies.push(r); return true; });
  const card = owner.questions![0];
  const answers = { x: { options: ['x1'], text: 'Full' } };
  registry.answer(card.id, { answers });
  assert.deepEqual(replies, [{ answers }]);
  finish(true);
  assert.deepEqual(JSON.parse(JSON.stringify(card)).answers, answers);
});

test('P01S15C07: OpenCode receives the choice value and complete note in its single string field', () => {
  const form = { sessionID: 'A', id: 'frm_1', metadata: { kind: 'question', tool: { messageID: 'm', id: 'c' } },
    fields: [{ key: 'q0', type: 'string', title: 'Color', options: [{ label: 'Blue', value: 'B' }], custom: true }] };
  const msg = { id: 'm', content: [{ id: 'c', type: 'tool', name: 'question', state: { status: 'running' } }] };
  const { answer } = openCodeForm(form, 'A', msg)!;
  assert.deepEqual(answer({ answers: { 0: { options: ['0'], text: 'light blue' } } }), { answer: { q0: 'B, light blue' } });
  assert.deepEqual(answer({ answers: { 0: { options: [], text: 'indigo' } } }), { answer: { q0: 'indigo' } });
});
