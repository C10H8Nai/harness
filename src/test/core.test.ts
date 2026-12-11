import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { DETECTORS, findCliFiles, isWorkspaceFile, listCliEntries, probeCli } from '../core/cliDetectors';
import { fakeCli, fakeCliSeq, fakeReplyCli } from './helpers';
import { ClaudeAdapter, parseClaudeLimits, parseClaudeUsage } from '../core/agents/claude';
import { CodexAdapter, parseCodexModels, parseCodexRateLimits } from '../core/agents/codex';
import { GeminiAdapter, agyError, outsideDirs, parseAgyModels } from '../core/agents/gemini';
import { OpenCodeAdapter, type OpenCodeMember } from '../core/agents/opencode';
import { resolveLocale, setLocale, t } from '../i18n';
import { Orchestrator, discussionTier, handoffMentions, mentionTaken, parseMentions, teamBrief } from '../core/orchestrator';
import { parsePlan, parseStatus, stripPlanBlock } from '../core/plan';
import { exhaustedUntil, quotaError } from '../core/quota';
import { manualMembers, registerMembers } from '../core/roster';
import { Router, effectiveUsage, heuristicAssessment, isSmallTalk, quotaPenalty, shiftTier, type RouteContext, type RouterConfig } from '../core/router';
import { appendDraft, menuLeft } from '../webview/util';
import { AGENT_IDS, AGENT_LABELS, type AgentAdapter, type AgentEvent, type AgentId, type AgentLimits, type Autonomy, type Prefs, type RunRequest } from '../core/types';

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
