import { ClaudeQuestions } from '../core/agents/claudeQuestions';
import { ClaudeTimers, TIMER_WATCH } from '../core/agents/claudeTimers';
import { acceptsQuestions, interruptQuestions, questionCuts, Questions } from '../core/questions';
import { messageRows as coreRows } from '../core/messageOrder';
import { tabStatus, waitingForUser, type QuestionReply } from '../core/types';

import { history, redo, undo } from '@codemirror/commands';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { trackChild, withProcessTracking } from '../core/processTracking';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import test from 'node:test';
import { DETECTORS, findCliFiles, isWorkspaceFile, listCliEntries, probeCli } from '../core/cliDetectors';
import { WS, acpStandIn, fakeCli, fakeCliSeq, fakeReplyCli, type Ways } from './helpers';
import { ClaudeAdapter, parseClaudeCommands, parseClaudeLimits, parseClaudeUsage, readCompaction } from '../core/agents/claude';
import { CodexAdapter, parseCodexModels, parseCodexRateLimits, parseCodexSkills, readCodexCompaction, readCodexContext } from '../core/agents/codex';
import { withoutRefusedShell } from '../core/agents/codexServer';
import { GeminiAdapter, acpConfig, agyError, geminiCommandKind, outsideDirs, parseAgyModels } from '../core/agents/gemini';
import { checkCli } from '../core/acp/check';
import { allowAsked, editsInside, lookOnly, realPath, refuseAll } from '../core/acp/permission';
import { readAcpCommands, runAcpTurn } from '../core/acp/run';
import { AcpAgentAdapter } from '../core/agents/acpAgent';
import { BUNDLED_DESCRIPTORS, descriptorFile, loadDescriptors, mayJoin, type CliCheck, type CliDescriptor } from '../core/cliDescriptors';
import { OpenCodeTimers, openCodeForm, OpenCodeMembers } from '../core/agents/opencodeQuestions';
import { OpenCodeAdapter, type OpenCodeMember } from '../core/agents/opencode';
import { CodexQuestions } from '../core/agents/codexQuestions';
import { GeminiMembers } from '../core/agents/geminiMembers';
import { resolveLocale, setLocale, t } from '../i18n';
import { handoffMentions, parseMentions, withoutAddressees } from '../core/mentions';
import { Orchestrator, SUBAGENT_STEPS, SUBAGENT_TEXT_CHARS, discussionTier, mentionTaken, mergeBackground, mergeSubagent, newConversation, pruneSubagents, sessionContext } from '../core/orchestrator';
import { agentName, setLooks } from '../core/appearance';
import { chatNotice, standingRules, turnText } from '../core/prompts/assemble';
import { chatRecord, chatSpeakers } from '../core/chatRecord';
import { ALERT_COLORS, CHAT_COLORS, chatAliases, chatLinks, chatColor, fitWidth, NO_COLOR, tabIcon, tabTitle, textWidth } from '../core/chatLabel';
import { PREDICT_TRIGGER } from '../core/suggestion';
import { listenLocal, nullLogger, resolveBinary, runJsonl } from '../core/proc';
import { supportsHistoryLock, Writer } from '../host/historyLock';
import { SharedHistory } from '../host/sharedHistory';
import { parsePlan, parseStatus, stripPlanBlock } from '../core/plan';
import { ChatSession } from '../host/session';
import { prompts } from '../core/prompts';
import { exhaustedUntil, quotaError } from '../core/quota';
import { manualMembers, registerMembers } from '../core/roster';
import { Router, effectiveUsage, heuristicAssessment, isSmallTalk, quotaPenalty, shiftTier, type RouteContext, type RouterConfig } from '../core/router';
import { chatKind, chatTags, endsTag, holdTag, keepTag, openTag, pickChat, settleTag, tagAt, waitingTags } from '../webview/chatChip';
import { attached, fileBody, fileKind, insertFiles, restoreFiles, takeBack } from '../webview/fileChip';
import { broughtIn, chips, chipsIn, sentText, withChips } from '../webview/chips';
import { appendDraft, contextText, latestSubagents, menuLeft, messageRows, subagentTime, toolIcon } from '../webview/util';
import { AGENT_IDS, AGENT_LABELS, COMMAND_QUERY, commandName, inboxText, messageText, parseNativeCommand, stopWork, type AgentAdapter, type AgentEvent, type AgentId, type AgentLimits, type AgentSession, type Autonomy, type BackgroundTask, type ChatMessage, type Conversation, type InboxText, type NativeCommand, type Prefs, type RunInbox, type RunRequest, type ToolPart } from '../core/types';
import { MemberQuestions } from '../core/memberQuestions';

const pkg = require('../../package.json');
const props = pkg.contributes.configuration.properties;
const config: RouterConfig = {
  classifier: 'heuristic',
  affinity: props['harness.routing.affinity'].default,
  models: props['harness.models'].default,
  strengths: props['harness.strengths'].default,
};
const router = new Router(() => config, {} as never, () => tmpdir());
// Read-only Gemini keeps settings of its own in the home folder (P01S15C09): not in the real one.
process.env.HOME = process.env.USERPROFILE = mkdtempSync(join(tmpdir(), 'harness-home-'));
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

test('opencode adapter: replays recorded runs, limits every agent, checks the session first, stops on time (P01S10C02)', async (testContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-opencode-'));
  const work = join(dir, 'work');
  const home = join(dir, 'home');
  mkdirSync(work);
  mkdirSync(join(home, 'agents'), { recursive: true });
  writeFileSync(join(home, 'opencode.json'), '{}');
  const fixture = (name: string) => readFileSync(join(__dirname, `../src/test/fixtures/opencode-${name}.jsonl`), 'utf8').trim().split(/\r?\n/);
  const recorded = { ping: fixture('ping'), thinking: fixture('thinking'), tool: fixture('tool') };
  const instance = (id: string, length: number) => ({ id, config: { context_length: length } });
  let loaded = [instance('other-instance', 204800)];
  let httpStatus = 200;
  const requests: string[] = [];
  testContext.mock.method(globalThis, 'fetch', async (url: URL) => {
    requests.push(String(url));
    return Response.json({ models: [
      { key: 'unrelated', loaded_instances: [instance('unrelated', 32768)] },
      { key: 'qwen', max_context_length: 1048576, loaded_instances: loaded },
    ] }, { status: httpStatus });
  });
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
  if (args[0] === 'debug' && args[1] === 'config') {
    const source = (baseURL) => ({ type: 'document', info: { providers: { lmstudio: { settings: { baseURL } } } } });
    return console.log(JSON.stringify([source('http://localhost:10001/v1'), source('http://localhost:2345/proxy/api/v1/')]));
  }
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
  const oc = new OpenCodeAdapter('qwen', () => member, undefined, join(dir, 'rules'));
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
  assert.deepEqual(r.out.context, { used: 17142, estimated: true, limit: 204800 }, 'the last step alone, with the window of the loaded instance');
  assert.deepEqual(requests, ['http://localhost:2345/proxy/api/v1/models']);
  assert.equal(r.out.sessionId, 'ses_db0fd3dc6ffeNL8Hx29wBg6oDF');
  assert.ok(r.events.some((e) => e.kind === 'tool' && e.name === 'Write' && /hello\.txt/.test(e.detail ?? '')));
  assert.ok(r.events.some((e) => e.kind === 'tool_done' && e.ok));
  assert.deepEqual(r.events.find((e) => e.kind === 'model'), { kind: 'model', model: 'lmstudio/qwen' }, 'the model it ran, from the session');
  assert.deepEqual(r.steps, ['debug agents', 'run --format', 'session export', 'debug config']);
  let run = r.calls[1];
  assert.deepEqual(run.args, ['run', '--format', 'json', '--standalone']);
  assert.equal(run.stdin, 'do it', 'the brief stays out of the chat (P01S22)');
  const brief = rules(run).instructions;
  assert.match(readFileSync(brief[0], 'utf8'), /^BRIEF\n\n\[Harness\] .*_ask_member and h\w+_reply_member\.$/);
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
  loaded = [instance('other-instance', 32768), instance('qwen', 65536)];
  r = await go({ autonomy: 'readonly', sessionId: 'ses_1', model: 'lmstudio/qwen#high', systemPrompt: 'BRIEF' });
  assert.ok(r.out.ok, r.out.error);
  assert.equal(r.out.text, '17 plus 8 is 25.');
  assert.deepEqual(r.steps, ['debug agents', 'session export', 'run --format', 'debug config']);
  assert.equal(r.out.context?.limit, 65536, 'the pinned instance wins, including a variant');
  run = r.calls[2];
  assert.deepEqual(run.args.slice(4), ['--agent', 'maid', '--model', 'lmstudio/qwen#high', '--session', 'ses_1']);
  assert.equal(run.stdin, 'do it');
  assert.deepEqual(rules(run).instructions, brief, 'every run reads the same file');
  list = lines(run);
  assert.deepEqual(list.filter((l) => l.startsWith('allow ') && !l.includes('external_directory')), ['allow read *', 'allow glob *', 'allow grep *']);

  for (const alternatives of [[], [instance('first', 2048), instance('second', 4096)]]) {
    loaded = alternatives;
    const { out } = await go({ model: 'lmstudio/qwen' });
    assert.ok(out.ok && out.context?.used && out.context.limit === undefined, 'unloaded or ambiguous; the catalog maximum is irrelevant');
  }
  loaded = [instance('qwen', 65536)];
  httpStatus = 401;
  const denied = await go({ model: 'lmstudio/qwen' });
  assert.ok(denied.out.ok && denied.out.context?.used && denied.out.context.limit === undefined, 'metadata failure preserves the answer and usage');
  const previousRequests = requests.length;
  const cloud = await go({ model: 'opencode/qwen' });
  assert.ok(cloud.out.ok && cloud.out.context?.limit === undefined);
  assert.equal(requests.length, previousRequests, 'a same-named cloud model never queries LM Studio');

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

  // Files the member keeps private (P01S10C04): out of reach while someone else is in the chat, whatever the permission.
  mode('tool');
  const unreadable = [' ', 7] as string[];
  for (const autonomy of ['readonly', 'auto', 'full'] as const) {
    const rulesOf = async (shared: boolean) => {
      const call = (await go({ autonomy, shared: () => shared, systemPrompt: 'BRIEF' })).calls[1];
      assert.deepEqual(rules(call).instructions, brief, 'the standing rules go along either way (P01S22)');
      return lines(call);
    };
    member.privateFiles = undefined;
    const plain = await rulesOf(true);
    member.privateFiles = ['persona/USER.md', ...unreadable];
    assert.deepEqual(await rulesOf(false), plain, `${autonomy}: alone, nothing changes`);
    list = await rulesOf(true);
    assert.deepEqual(list.slice(0, plain.length), plain);
    const hidden = list.slice(plain.length);
    for (const f of [join(home, 'persona', 'USER.md'), '../home/persona/USER.md', '../home/persona/USER.md/*']) {
      for (const a of ['read', 'edit']) assert.ok(hidden.includes(`deny ${a} ${f}`), `${autonomy}: ${a} ${f}`);
    }
    assert.ok(hidden.includes('deny shell *persona?USER.md*'));
    assert.ok(hidden.every((l) => l.startsWith('deny ') && l.includes('USER.md')), 'the rest of the home stays readable');
  }
  member.privateFiles = undefined;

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
  assert.match(fresh.req.prompt, /\[Qwen\] : I picked heron\.txt/, 'with its own earlier reply in the context');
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

test('mentions: paths, links and code never expand the panel audience', () => {
  const samples = [
    'node_modules/@team/ui/index.ts', '@all/package', 'src/@claude', '@team.json', 'D:\\專案\\@team\\ui', 'C:\\@gemini',
    'https://example.org/?q=@team', 'https://host/#@gemini', '[docs](https://example.org/?to=@all)',
    'vscode://file/read?to=@claude', '`@team`', '``sh `@all` ``', '\n```ts\n@claude\n```', '\n\n    @gemini',
  ];
  for (const parse of [parseMentions, handoffMentions]) {
    for (const sample of samples) {
      assert.deepEqual(parse('@codex check ' + sample), { agents: ['codex'], all: false }, sample);
    }
    assert.deepEqual(parse('https://example.org/@team，請 @claude + **@codex**'), { agents: ['claude', 'codex'], all: false });
    assert.deepEqual(parse('@team please check `@codex`'), { agents: [], all: true });
    assert.deepEqual(parse('@claude /compact'), { agents: ['claude'], all: false });
  }
});

test('mentions: private Telegram messages still use the original matching rules', () => {
  assert.deepEqual(parseMentions('`@codex` and src/@team', true), { agents: ['codex'], all: true });
  assert.deepEqual(handoffMentions('`@codex` and src/@team', true), { agents: [], all: true });
});

test('handoff mentions: an agent addresses colleagues in prose, not in code or quotes', () => {
  const reply = ['Готово.', '```sh\n@gemini run\n```', '> @claude, как просил CEO', '## @Codex: проверь `src/a.ts`'].join('\n');
  assert.deepEqual(handoffMentions(reply), { agents: ['codex'], all: false });
  // Inline code shows a name, like a code block does: only the @name in prose passes the turn.
  assert.deepEqual(handoffMentions('`@claude`, `@gemini` — изучите документ'), { agents: [], all: false });
  assert.deepEqual(handoffMentions('``a `@all` b`` and\n`@codex` then @claude'), { agents: ['claude'], all: false });
  // Read as the panel shows it: an escaped backtick opens nothing, and three backticks inside a line are no fence.
  assert.deepEqual(handoffMentions('Type \\` then `@all`. @gemini, your turn.'), { agents: ['gemini'], all: false });
  assert.deepEqual(handoffMentions('Fence with ```` ``` ````, then @gemini reviews.'), { agents: ['gemini'], all: false });
  // A stray backtick stays in its own list item or paragraph, whatever the line endings.
  for (const nl of ['\n', '\r\n']) {
    assert.deepEqual(handoffMentions(`- Press the \` key.${nl}- @codex, check \`README.md\`.`), { agents: ['codex'], all: false });
    assert.deepEqual(handoffMentions(`Use the \` key.${nl}${nl}@codex, merge it. \`x\``), { agents: ['codex'], all: false });
  }
  assert.deepEqual(handoffMentions('пакет @nuxt/ui и admin@example.local'), { agents: [], all: false });
  // A suggestion marker names no one, wherever it ended up (P01S27C01).
  assert.deepEqual(handoffMentions('Done.\n<!-- next: ask @gemini -->\n@codex, review it.'), { agents: ['codex'], all: false });
  assert.deepEqual(handoffMentions('@codex, review it.\n<!-- NEXT: @claude next -->\nP.S. tests pass.'), { agents: ['codex'], all: false });
  assert.deepEqual(handoffMentions('All set.\n<!-- next: @all, wrap up\nP.S. done.'), { agents: [], all: false });
  assert.deepEqual(handoffMentions('<!-- next: @gemini\n@codex go <!-- note -->'), { agents: ['codex'], all: false });
  assert.deepEqual(handoffMentions('Write `<!-- next: @gemini -->` last, then @codex checks.'), { agents: ['codex'], all: false });
  // A quoted prefix keeps its code: the backticks stay paired, and the rest of its line still counts.
  assert.deepEqual(handoffMentions('The prefix is `<!-- next:`.\nThe example is `@gemini`.'), { agents: [], all: false });
  assert.deepEqual(handoffMentions('The prefix is `<!-- next:`, @codex please check.'), { agents: ['codex'], all: false });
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

  const brief = () => standingRules({ self: 'Codex', team: [] });
  assert.match(brief(), /^Your name in this chat is Codex\./);
  assert.match(router.roster(ctx()), /- Claude \(agent: "claude"\): architecture and complex .* Subscription limit used: 0%\./);
  const custom = new Router(() => ({ ...config, strengths: { codex: 'only tests' } }), {} as never, () => tmpdir());
  assert.match(custom.roster(ctx()), /"codex"\): only tests /);
  assert.match(custom.roster(ctx()), /"claude"\): architecture and complex/);

  setLocale('ru');
  try {
    assert.match(brief(), /^Твоё имя в этом чате — Codex\./);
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

  // The speaker tag's colon follows the language (P01S27 D6): only who speaks has to match.
  const marker = (text: string) => text.split('\n').filter((l) => /^(\[CEO\](?: : |：)|```|\{")/.test(l)).map((l) => l.replace(/"(title|task|reason)": "[^"]*"/g, '"$1": ""').replace(/^\[CEO\](?: : |：).*/, '[CEO]'));
  const english = [prompts().lead('goal', 'roster'), prompts().report('goal', 2, 'tasks', 'roster')].map(marker);

  setLocale('zh-tw');
  try {
    assert.match(standingRules({ self: 'Codex', team: [] }), /^你在這個對話裡的名字是 Codex，使用者是 CEO，由他交辦任務、做決定。/);
    assert.match(router.roster(ctx()), /- Claude（agent: "claude"）：架構與程式庫中複雜的.*訂閱額度已用 0%。/);
    assert.equal(heuristicAssessment('').reason, '依文字判斷');
    assert.equal(t().composer.autonomy.full.label, '完全存取');
    const chinese = [prompts().lead('goal', 'roster'), prompts().report('goal', 2, 'tasks', 'roster')].map(marker);
    assert.deepEqual(chinese, english, 'the [CEO] label and the team-plan / team-status blocks are the same in every language');
    assert.equal(english[0][0], '[CEO]');
    assert.match(prompts().lead('goal', 'roster'), /^\[CEO\]：goal\n/, 'a full-width colon in Chinese');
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
  // The last request of the main thread (2 + 3417 written to the cache + 27601 read from it, 7 written out), and the
  // window the result gives for its model.
  assert.deepEqual(out.context, { used: 31027, estimated: true, limit: 1_000_000 });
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

type CodexStep =
  | { ask: object; member?: 'ask_member' | 'reply_member'; bad?: 'thread' | 'turn' | 'call' | 'args' | 'tool' | 'ack' | 'swap'; duplicate?: boolean; early?: boolean; disconnect?: boolean }
  | { collide: true }
  | { say: string }
  | { tool: string; exit?: number; steer?: boolean }
  /** The finished `imageGeneration` item, as `codex app-server` 0.177.3 sends it. */
  | { draw: object }
  /** Any other item, whole. */
  | { item: object }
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
  /** The user's own `developer_instructions`. */
  own?: string;
  servers?: Record<string, object>;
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
    } else if (s.draw) {
      send('item/started', { item: { type: 'imageGeneration', id, status: 'in_progress', result: '' } });
      send('item/completed', { item: { type: 'imageGeneration', id, status: 'completed', result: 'BASE64', failure: null, ...s.draw } });
    } else if (s.item) {
      send('item/started', { item: { id, ...s.item } });
      send('item/completed', { item: { id, ...s.item } });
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
    // The task is the message's last block, after what Harness says about the turn (P01S27 D1).
    const steps = o.scripts[Object.keys(o.scripts).find((key) => text.split('\\n\\n---\\n\\n').at(-1).includes(key))];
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
  if (m.method === 'config/read' && o.own) return out({ id: m.id, result: { config: { developer_instructions: o.own, mcp_servers: o.servers } } });
  if (m.method === 'turn/interrupt') { interrupted.add(p.turnId); wake(); return out({ id: m.id, result: {} }); }
  if (m.id !== undefined) out({ id: m.id, error: { code: -32601, message: 'unknown' } });
}).on('close', () => process.exit(0));
`,
  );
  chmodSync(bin, 0o755);
  if (process.platform === 'win32') writeFileSync(`${bin}.cmd`, '@node "%~dp0cli" %*\r\n');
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
  // One taken back before its turn to be written doesn't hold up the next (P01S25C03).
  // Its words are asked for as it is written: they may change while it waits (P01S25C04).
  let sent = false;
  const writes = ['one', 'withdrawn', 'two'].map((text) => inbox.write!(() => (sent ? text : 'too early'), () => cuts.push(text), () => text !== 'withdrawn'));
  sent = true;
  await eventually(() => cuts.length === 2, 'both taken while still active');
  writeFileSync(hold, '');
  assert.ok((await run).ok);
  assert.deepEqual(await Promise.all(writes), ['adopted', 'missed', 'adopted']);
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
    if (steer === 'wrongTurn') {
      for (const text of ['@codex second', '@codex withdrawn', '@codex third']) await session.run({ type: 'send', text, prefs, priority: true });
      const { id } = conv.followups!.find((f) => f.text === '@codex withdrawn')!;
      assert.ok(session.orch.retract(id), 'not written yet: it can go back (P01S25C03)');
      assert.ok(session.orch.received([id]));
    }
    if (steer === 'echoFirst') {
      await eventually(() => conv.messages.some((m) => m.steered), 'the message is shown before turn end');
      writeFileSync(hold, '');
    }
    if (steer === 'waitStop') {
      await eventually(() => fake.log().some((m) => m.method === 'turn/steer'), 'request sent before stop');
      assert.equal(session.orch.retract(card.id), false, 'Codex may be reading it');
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
        assert.doesNotMatch(next, /@codex correction|withdrawn/);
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

test('commands say what ran them and what they ran (P01S14C03)', async () => {
  // As `codex app-server` 0.177.3 sends a PowerShell command: a quoted command line, with the script apart from it.
  const powershell = (script: string) => ({
    type: 'commandExecution',
    command: `"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -NoProfile -Command '${script}'`,
    commandActions: [{ type: 'unknown', command: script }],
    exitCode: 0,
  });
  const cmds = ['rg -n todo src', 'ls src'];
  const calls: [string, object][] = [
    ['run', { cmd: 'ls src', cwd: 'C:\\p' }],
    ['run_batch', { cmds, cwd: 'C:\\p' }],
    ['run_batch', { jobs: [{ cmd: 'npm test', id: 'a' }] }],
    ['session', { action: 'start', cmd: 'npm run dev' }],
    ['session', { action: 'write', id: 's1', input: 'typed text' }],
  ];
  const fastsh = ['fastsh: ls src', 'fastsh: 2 commands: rg -n todo src', 'fastsh: npm test', 'fastsh: start npm run dev', 'fastsh: write s1'];
  const items = [
    powershell('Get-Location | Select-Object Path'),
    powershell('$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $ErrorActionPreference = "Stop"\nrg -n todo src'),
    powershell('[System.Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)\n[System.Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\nrg -n todo src'),
    powershell('[Console]::OutputEncoding'),
    { type: 'commandExecution', command: "/bin/bash -lc 'rg todo | head'", commandActions: [{ type: 'search', command: 'rg todo' }], exitCode: 0 },
    { type: 'mcpToolCall', server: 'docs', tool: 'find', arguments: { q: 'x' }, status: 'completed' },
    ...calls.map(([tool, args]) => ({ type: 'mcpToolCall', server: 'fastsh', tool, arguments: args, status: 'completed' })),
  ];
  const labels = async (run: (onEvent: (e: AgentEvent) => void) => Promise<{ ok: boolean; error?: string }>) => {
    const events: AgentEvent[] = [];
    const out = await run((e) => events.push(e));
    assert.ok(out.ok, out.error);
    return events.flatMap((e) => (e.kind === 'tool' ? [e.detail ? `${e.name}: ${e.detail}` : e.name] : []));
  };
  const signal = new AbortController().signal;
  const codex = new CodexAdapter(() => fakeCodex({ scripts: { go: [...items.map((item) => ({ item })), { done: true as const }] } }).bin);
  assert.deepEqual(await labels((onEvent) => codex.run({ prompt: 'go', cwd: tmpdir(), autonomy: 'full' }, onEvent, signal)), [
    'PowerShell: Get-Location | Select-Object Path',
    'PowerShell: rg -n todo src',
    'PowerShell: rg -n todo src',
    'PowerShell: [Console]::OutputEncoding',
    "Shell: /bin/bash -lc 'rg todo | head'",
    'docs.find',
    ...fastsh,
  ]);

  const stream = join(mkdtempSync(join(tmpdir(), 'harness-fastsh-')), 'claude.jsonl');
  const content = calls.map(([tool, input], i) => ({ type: 'tool_use', id: `f${i}`, name: `mcp__fastsh__${tool}`, input }));
  writeFileSync(stream, [{ type: 'assistant', message: { id: 'm', content } }, { type: 'result', subtype: 'success', result: 'ok' }].map((l) => JSON.stringify(l)).join('\n') + '\n');
  assert.deepEqual(await labels((onEvent) => new ClaudeAdapter(() => fakeCli(stream)).run({ prompt: 'x', cwd: tmpdir(), autonomy: 'full' }, onEvent, signal)), fastsh);
  assert.deepEqual(['PowerShell', 'fastsh', 'fastsh.run_batch'].map(toolIcon), ['terminal', 'terminal', 'tools'], 'chats from before keep their icon');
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
    own: 'OWN',
    servers: { fastsh: { enabled: true } },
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
  assert.equal(turn.input[0].text, 'first');
  assert.equal(find('thread/start').developerInstructions, 'OWN\n\nBRIEF', 'apart from the chat, next to the user\'s own (P01S22)');

  const mark = fake.log().length;
  const resumed: AgentEvent[] = [];
  const again = await codex.run({ prompt: 'again', cwd, autonomy: 'readonly', sessionId: 'EXEC-OLD', systemPrompt: 'BRIEF' }, (e) => resumed.push(e), signal);
  assert.deepEqual(resumed[0], { kind: 'session', id: 'EXEC-OLD' }, 'said once the thread has the prompt (P01S22C02)');
  assert.ok(again.ok, again.error);
  assert.equal(again.sessionId, 'EXEC-OLD');
  assert.deepEqual(again.usage, { input: 300, output: 10, cached: 20 }, 'only what this turn added to the thread');
  assert.equal(find('thread/start', mark), undefined);
  assert.deepEqual([find('thread/resume', mark).threadId, find('thread/resume', mark).sandbox, find('thread/resume', mark).approvalPolicy], ['EXEC-OLD', 'read-only', 'never']);
  turn = find('turn/start', mark);
  assert.deepEqual(turn.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.equal(turn.input[0].text, 'again');
  assert.equal(find('thread/resume', mark).developerInstructions, 'OWN\n\nBRIEF', 'for the next compaction');
  // Short of full access Codex refuses FastSH but would still list it.
  const hidden = { 'mcp_servers.fastsh.enabled': false };
  assert.deepEqual([find('thread/start').config, find('thread/resume', mark).config], [hidden, hidden]);
  const readonly = (mcp_servers?: object) => withoutRefusedShell({ config: { mcp_servers } }, 'readonly');
  const approved = [{ default_tools_approval_mode: 'approve' }, { tools: { run: { approval_mode: 'approve' } } }];
  for (const servers of [undefined, { other: {} }, ...approved.map((fastsh) => ({ fastsh }))]) assert.equal(readonly(servers), undefined);
  // Settings that approve nothing leave it refused.
  for (const fastsh of [{ tools: {} }, { tools: { run: { output_token_limit: 30000 } } }, { default_tools_approval_mode: 'prompt' }]) assert.deepEqual(readonly({ fastsh }), hidden);

  const json = await codex.run({ prompt: 'json', cwd, autonomy: 'full', sessionId: 'EXEC-OLD', systemPrompt: 'BRIEF', jsonSchema: { type: 'object' } }, () => {}, signal);
  assert.deepEqual(json.structured, { ok: true });
  turn = fake.log().filter((m) => m.method === 'turn/start').at(-1).params;
  assert.deepEqual([turn.sandboxPolicy, turn.outputSchema], [{ type: 'dangerFullAccess' }, { type: 'object' }]);
  assert.equal(fake.log().filter((m) => m.method === 'thread/resume').at(-1).params.config, undefined, 'FastSH stays with full access');
  const pids = fake.log().flatMap((m) => (m.pid ? [m.pid] : []));
  assert.equal(pids.length, 3, 'one server per run when runs take turns');
  await eventually(() => !pids.some(running), 'no app server is left running');

  // A stop that lands between the two calls of a compaction leaves the thread as it is.
  const logged = fake.log().length;
  assert.equal((await codex.compact({ sessionId: 'EXEC-OLD', cwd, systemPrompt: 'BRIEF' }, AbortSignal.abort())).ok, false);
  assert.equal(fake.log().length, logged);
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
  const heard: AgentEvent[] = [];
  const locked = await codex.run({ prompt: 'flaky', cwd, autonomy: 'auto', sessionId: 'LOCKED' }, (e) => heard.push(e), signal);
  assert.ok(!heard.some((e) => e.kind === 'session'), 'the thread never took the prompt (P01S22C02)');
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
  const waits = (events: AgentEvent[]) => events.flatMap((e) => (e.kind === 'stopping' ? [e.message] : []));
  assert.deepEqual([waits(a), waits(b)], [[t().cli.stopShared], []], 'A says what it waits for (P01S25C03)');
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
  // The last model call (11973 in, 3 out); agy gives no window.
  assert.deepEqual(out.context, { used: 11976, estimated: true });
});

test('context: Codex reads its own count from the rollout; a session keeps its figure, a new one starts without', async () => {
  const home = mkdtempSync(join(tmpdir(), 'harness-codex-'));
  const d = new Date();
  const dir = join(home, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  mkdirSync(dir, { recursive: true });
  const count = (info: unknown) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info } });
  const info = { total_token_usage: { total_tokens: 900_000 }, last_token_usage: { total_tokens: 234_704 }, model_context_window: 258_400 };
  // The newest count, then a final message longer than one chunk read from the end.
  const long = JSON.stringify({ type: 'response_item', payload: { text: 'x'.repeat(300 * 1024) } });
  writeFileSync(join(dir, 'rollout-2026-12-08T10-00-00-thread-1.jsonl'), [count({ ...info, last_token_usage: { total_tokens: 5 } }), count(info), count(null), long, ''].join('\n'));
  // A thread begun weeks ago still writes to its first day's file.
  const old = new Date(Date.now() - 40 * 86_400_000);
  const oldDir = join(home, 'sessions', String(old.getFullYear()), String(old.getMonth() + 1).padStart(2, '0'), String(old.getDate()).padStart(2, '0'));
  mkdirSync(oldDir, { recursive: true });
  writeFileSync(join(oldDir, 'rollout-old-thread-3.jsonl'), count({ last_token_usage: { total_tokens: 1234 }, model_context_window: 258_400 }) + '\n');
  const was = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    // The newest count with figures, not the whole-thread total: Codex's own, so no estimate.
    assert.deepEqual(await readCodexContext('thread-1'), { used: 234_704, limit: 258_400 });
    assert.equal(await readCodexContext('thread-2'), undefined);
    assert.deepEqual(await readCodexContext('thread-3'), { used: 1234, limit: 258_400 });
  } finally {
    if (was === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = was;
  }

  const before = { id: 's1', seen: 3, context: { used: 100, limit: 1000 } };
  const now = { used: 200, estimated: true };
  assert.deepEqual(sessionContext(before, { ok: true, text: '', sessionId: 's1', context: now }), now);
  assert.deepEqual(sessionContext(before, { ok: false, text: '', sessionId: 's1' }), before.context, 'a run that told nothing keeps the figure');
  assert.equal(sessionContext(before, { ok: true, text: '', sessionId: 's2' }), undefined, 'a new session starts without');
  assert.equal(sessionContext(undefined, { ok: true, text: '', sessionId: 's1' }), undefined);

  // Claude stopped once the second request has begun to answer: its figure, though the reply and the result never came.
  const cut = join(mkdtempSync(join(tmpdir(), 'harness-cut-')), 'claude-cut.jsonl');
  const recorded = readFileSync(resolve(__dirname, '../src/test/fixtures/claude-stream.jsonl'), 'utf8').split(/\r?\n/);
  writeFileSync(cut, recorded.slice(0, 26).join('\n') + '\n');
  const stopped = await new ClaudeAdapter(() => fakeCli(cut)).run({ prompt: 'x', cwd: tmpdir(), autonomy: 'readonly' }, () => {}, new AbortController().signal);
  assert.deepEqual(stopped.context, { used: 31027, estimated: true });

  const about = t().agents.contextEstimate;
  assert.equal(contextText({ used: 31027, limit: 1_000_000, estimated: true }), `${about('31k')} / 1.0M · 3%`);
  assert.equal(contextText({ used: 234_704, limit: 258_400 }), '235k / 258k · 91%');
  assert.equal(contextText({ used: 11976, estimated: true }), `${about('12k')} / —`);
  assert.equal(contextText(undefined), '— / —');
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

/** A lead that plans one task with `model`, then whatever `reply` says; every request each agent got is kept. */
function teamOf(agent: AgentId, model: string | undefined, models: () => RouterConfig['models'], list: () => string[] = () => []) {
  const runs: { agent: AgentId; req: RunRequest }[] = [];
  const limits: Partial<Record<AgentId, AgentLimits>> = {};
  let spent = false;
  const fake = (id: AgentId): AgentAdapter => ({
    id,
    detect: async () => ({ id, installed: true }),
    run: async (req) => {
      runs.push({ agent: id, req });
      if (spent && id === agent) return { ok: false, text: '', error: 'usage limit reached. resets in 3 hours' };
      const text = req.prompt.includes('team-plan') && !req.prompt.includes('team-status')
        ? '```team-plan\n' + JSON.stringify({ tasks: [{ id: 't1', title: 'T', agent, domain: 'other', tier: 'standard', dependsOn: [], task: 'do t1', model }] }) + '\n```'
        : 'done';
      return { ok: true, text };
    },
  });
  const gemini = new GeminiAdapter(() => '');
  const adapters = { claude: fake('claude'), codex: fake('codex'), gemini: { ...fake('gemini'), chooseModel: gemini.chooseModel } };
  const orch = new Orchestrator({
    adapters, router: new Router(() => ({ ...config, models: models() }), adapters, () => tmpdir(), list),
    log: nullLogger, cwd: () => tmpdir(), available: () => ['claude', 'codex', 'gemini'], limits: () => limits,
    onLimits() {}, onRunEnd() {}, onChange() {}, onSettled() {}, maxIterations: () => 1, maxHandoffs: () => 0, hasQueued: () => false,
    onExhausted: (id, exhausted) => { if (exhausted) limits[id] = { updatedAt: 0, exhausted }; },
  });
  const used = ({ req }: { req: RunRequest }) => [req.model, req.effort];
  const tasks = () => orch.conversation.messages.filter((m) => m.kind === 'task');
  return { orch, runs, used, tasks, outOfQuota: () => { spent = true; } };
}

test("P01S20C02: a team task's model and effort are settled together, for its first run and a retry alike", async () => {
  const table = { ...config.models, gemini: { standard: { model: 'gemini-neon-low', effort: 'low' } } } as RouterConfig['models'];
  const list = ['gemini-neon-low', 'gemini-neon-high', 'gemini-4-hydrogen-low', 'gemini-4-hydrogen-high'];
  const high = 'gemini-4-hydrogen-high', bare = 'gemini-4-hydrogen';
  for (const [agent, assigned, pinned, pinnedEffort, model, effort] of [
    ['gemini', undefined, undefined, undefined, 'gemini-neon-low', 'low'],
    ['gemini', high, undefined, undefined, high, 'high'],
    ['gemini', high, undefined, 'low', high, 'high'],
    ['gemini', bare, undefined, undefined, bare, 'low'],
    ['gemini', bare, undefined, 'high', bare, 'high'],
    ['gemini', high, 'gemini-neon', undefined, 'gemini-neon-low', 'low'],
    ['gemini', high, 'gemini-neon', 'max', 'gemini-neon-high', 'high'],
    ['codex', 'gpt-x', undefined, undefined, 'gpt-x', 'medium'],
    ['codex', 'gpt-x', undefined, 'high', 'gpt-x', 'high'],
    ['codex', 'gpt-x', 'gpt-pin', undefined, 'gpt-pin', 'medium'],
  ] as const) {
    const label = [agent, assigned, pinned, pinnedEffort].join(' ');
    const { orch, runs, used, tasks } = teamOf(agent, assigned, () => table, () => list);
    const prefs: Prefs = { mode: 'team', profile: 'balanced', autonomy: 'readonly', autopilot: true,
      ...(pinned && { models: { [agent]: pinned } }), ...(pinnedEffort && { efforts: { [agent]: pinnedEffort } }) };
    await orch.send('build it', prefs);
    await orch.rerun(tasks()[0].id, prefs, false);
    assert.deepEqual(runs.filter((r) => r.agent === agent).map(used), [[model, effort], [model, effort]], label);
    assert.deepEqual(tasks().map((m) => [m.route?.model, m.route?.effort]), [[model, effort], [model, effort]], label);
  }
  // Whoever takes a task over gets their own model, then and on a retry: the lead's choice was for the first agent.
  const { orch, runs, used, tasks, outOfQuota } = teamOf('gemini', high, () => table, () => list);
  const prefs: Prefs = { mode: 'team', profile: 'balanced', autonomy: 'readonly', autopilot: true };
  await orch.send('build it', prefs);
  outOfQuota();
  await orch.rerun(tasks()[0].id, prefs, false);
  await orch.rerun(tasks()[0].id, prefs, false);
  const taken = runs.at(-1)!;
  assert.notEqual(taken.agent, 'gemini');
  assert.deepEqual(used(taken), Object.values(table[taken.agent]!.standard!));
  assert.equal(orch.conversation.messages.flatMap((m) => m.plan ?? [])[0].model, undefined);
});

test('P01S20C02: with effort on Auto each difficulty uses its own table entry, whatever model is pinned', async () => {
  const efforts = { default: ['medium', 'high', 'high'], xhigh: ['xhigh', 'xhigh', 'xhigh'] };
  for (const name of ['default', 'xhigh'] as const) {
    const own = Object.fromEntries(['standard', 'hard', 'critical'].map((tier) => [tier, { model: 'gpt-table', effort: 'xhigh' }]));
    const { orch, runs, used } = teamOf('codex', undefined, () => (name === 'default' ? config.models : { ...config.models, codex: own }) as RouterConfig['models']);
    const tasks = ['@codex rename a variable', '@codex debug this race condition', '@codex critical production outage'];
    const ask = async (prefs: Partial<Prefs>) => {
      const from = runs.length;
      for (const text of tasks) await orch.send(text, { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: true, models: { codex: 'gpt-pin' }, ...prefs });
      return runs.slice(from);
    };
    const pinned = (effort: string[]) => effort.map((e) => ['gpt-pin', e]);
    assert.deepEqual((await ask({})).map(used), pinned(efforts[name]), name);
    assert.deepEqual((await ask({ efforts: { codex: 'low' } })).map(used), pinned(['low', 'low', 'low']), 'picked by hand');
    // Back on Auto, and with another permission: neither the old pick nor the access level changes the effort.
    for (const autonomy of ['readonly', 'auto', 'full'] as const) {
      const again = await ask({ autonomy });
      assert.deepEqual(again.map(used), pinned(efforts[name]), autonomy);
      assert.ok(again.every((r) => r.req.autonomy === autonomy));
    }
  }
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
  // Editable, not full access: full access runs over `agy acp` now (P01S17C01), which this stand-in doesn't speak.
  for (const autonomy of ['readonly', 'auto'] as const) {
    const out = await gemini.run({ prompt: 'x', cwd, autonomy }, () => {}, new AbortController().signal);
    assert.ok(out.ok, out.error);
  }
  for (const rule of ['write_file(*)', 'command(*)', 'mcp(*)']) assert.ok(runs[0].includes(rule), rule);
  assert.doesNotMatch(runs[0], /--mode plan|--dangerously-skip-permissions/);
  assert.doesNotMatch(runs[1], /--settings/, 'editable stays as it is');
});

test('gemini (agy) adapter: an old error that agy repeats in the result does not fail a run that answered', async () => {
  // Recorded live with agy 1.4.12: the conversation hit "stream idle timeout" 11 days earlier; this run answered
  // "OK" and exited 0, yet the result says status ERROR, that old error and finished_reason "error".
  const runs: string[] = [];
  const log = { info: (m: string) => m.startsWith('$ ') && runs.push(m), error: () => {} };
  const out = await new GeminiAdapter(() => fakeCliSeq(['gemini-stale-error.jsonl']), log).run(
    { prompt: 'x', cwd: WS, autonomy: 'readonly', sessionId: '9e2bf144-848b-4fe4-87a5-2666bb4704af' },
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
    new GeminiAdapter(() => bin, log).run({ prompt: 'x', cwd: WS, autonomy: 'readonly', sessionId: '99572dd6-0dc7-4015-9d24-268783d4cebd' }, () => {}, new AbortController().signal);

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
    const out = await gemini.run({ prompt: 'x', cwd, autonomy: 'readonly', model, effort: 'low' }, () => {}, new AbortController().signal);
    assert.ok(out.ok, out.error);
  }
  assert.deepEqual(runs.map((r) => r.includes('--effort low')), [false, false, false, true]);
});

test('crash resume (P01S13): the session is kept as the CLI names it, saves come at most every few seconds, a run cut off is marked interrupted and resumed by the next prompt', async () => {
  let release!: () => void;
  let finish!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const last = new Promise<void>((r) => (finish = r));
  const asked: RunRequest[] = [];
  const claude = {
    id: 'claude',
    detect: async () => ({ id: 'claude', installed: true }),
    async run(req: RunRequest, onEvent: (e: AgentEvent) => void) {
      asked.push(req);
      onEvent({ kind: 'session', id: 'S1' });
      onEvent({ kind: 'tool', id: 't1', name: 'Read', detail: '1.txt' });
      onEvent({ kind: 'tool_done', id: 't1', ok: true });
      onEvent({ kind: 'tool', id: 't2', name: 'Read', detail: '2.txt' });
      for (let i = 1; i <= 5; i++) onEvent({ kind: 'text', delta: `step ${i}. ` });
      if (asked.length === 1) {
        await held;
        // Written after the chat was saved: saved in its turn, a few seconds later.
        onEvent({ kind: 'text', delta: 'step 6. ' });
        await last;
      }
      return { ok: true, text: '', sessionId: 'S1' };
    },
  } as unknown as AgentAdapter;
  const adapters = { claude, codex: claude, gemini: claude } as Record<AgentId, AgentAdapter>;
  const saves: Conversation[] = [];
  const orch = new Orchestrator({
    adapters,
    router: new Router(() => ({ classifier: 'heuristic', affinity: {}, models: {}, strengths: {} }), adapters, () => tmpdir()),
    log: { info: () => {}, error: () => {} },
    cwd: () => tmpdir(),
    available: () => ['claude'],
    limits: () => ({}),
    onLimits: () => {},
    onExhausted: () => {},
    onRunEnd: () => {},
    onChange: () => {},
    onSettled: () => {},
    onCheckpoint: (conv) => saves.push(structuredClone(conv)),
    maxIterations: () => 1,
    hasQueued: () => false,
    maxHandoffs: () => 0,
  });
  const prefs = { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: false } as const;
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(ok());
  };
  const running = orch.send('@claude sort the test data', prefs);
  await until(() => asked.length === 1);
  assert.equal(orch.conversation.sessions.claude?.id, 'S1', 'kept before the run ends');
  assert.equal(saves.length, 1, 'the first change is saved at once, the burst after it waits');
  assert.deepEqual(saves[0].messages.map((m) => m.role), ['user'], 'the prompt is kept before the CLI says anything');
  await until(() => saves.length === 2);
  const crashed = saves[1];
  const cut = crashed.messages.find((m) => m.agent === 'claude')!;
  const words = (m: typeof cut) => m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : []));
  assert.deepEqual([cut.status, words(cut)], ['streaming', ['step 1. step 2. step 3. step 4. step 5. ']], 'the last change saved too');
  release();
  await until(() => saves.some((c) => c.messages.some((m) => m.parts.some((p) => p.type === 'text' && p.text.endsWith('step 6. ')))));
  finish();
  await running;

  // Reopened from what was saved before the crash: the run keeps its words, interrupted, and the next prompt carries on.
  orch.load(crashed);
  const kept = orch.conversation.messages.find((m) => m.agent === 'claude')!;
  const tools = kept.parts.flatMap((p) => (p.type === 'tool' ? [p.status] : []));
  assert.deepEqual([kept.status, kept.interrupted, words(kept).length, tools], ['stopped', true, 1, ['ok', 'stopped']], 'a tool cut off stops spinning, stopped rather than failed');
  await orch.send('@claude where were we?', prefs);
  assert.equal(asked[1].sessionId, 'S1', 'resumes the session it was cut off in');
  assert.equal(orch.conversation.messages.filter((m) => m.agent === 'claude').length, 2, 'a new message, not the interrupted one');
});

test('crash resume (P01S13): a chat opened while another one\'s save waits is saved too; closing the window marks a run interrupted, Stop does not', async () => {
  const asked: RunRequest[] = [];
  const claude = {
    id: 'claude',
    detect: async () => ({ id: 'claude', installed: true }),
    async run(req: RunRequest, onEvent: (e: AgentEvent) => void, signal: AbortSignal) {
      asked.push(req);
      const n = asked.length;
      onEvent({ kind: 'session', id: `S${n}` });
      onEvent({ kind: 'text', delta: `answer ${n}` });
      // After the first, runs wait quietly (a long tool) until stopped.
      if (n > 1) await new Promise<void>((r) => signal.addEventListener('abort', () => r()));
      return { ok: !signal.aborted, text: '', sessionId: `S${n}` };
    },
  } as unknown as AgentAdapter;
  const adapters = { claude, codex: claude, gemini: claude } as Record<AgentId, AgentAdapter>;
  const saves: Conversation[] = [];
  const orch = new Orchestrator({
    adapters,
    router: new Router(() => ({ classifier: 'heuristic', affinity: {}, models: {}, strengths: {} }), adapters, () => tmpdir()),
    log: { info: () => {}, error: () => {} },
    cwd: () => tmpdir(),
    available: () => ['claude'],
    limits: () => ({}),
    onLimits: () => {},
    onExhausted: () => {},
    onRunEnd: () => {},
    onChange: () => {},
    onSettled: () => {},
    onCheckpoint: (conv) => saves.push(structuredClone(conv)),
    maxIterations: () => 1,
    hasQueued: () => false,
    maxHandoffs: () => 0,
  });
  const prefs = { mode: 'auto', profile: 'balanced', autonomy: 'readonly', autopilot: false } as const;
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(ok());
  };
  const said = (conv: Conversation, text: string) => conv.messages.some((m) => m.parts.some((p) => p.type === 'text' && p.text === text));

  await orch.send('@claude first', prefs);
  const b = newConversation();
  orch.load(b);
  const second = orch.send('@claude second', prefs);
  await until(() => asked.length === 2);
  await until(() => saves.some((c) => c.id === b.id && c.sessions.claude?.id === 'S2' && said(c, 'answer 2')));
  orch.stop(true);
  await second;
  const closed = b.messages.find((m) => m.agent === 'claude')!;
  assert.deepEqual([closed.status, closed.interrupted], ['stopped', true], 'closing the window');

  const third = orch.send('@claude third', prefs);
  await until(() => asked.length === 3);
  orch.stop();
  await third;
  const stopped = b.messages.filter((m) => m.agent === 'claude').at(-1)!;
  assert.deepEqual([stopped.status, stopped.interrupted], ['stopped', undefined], 'the CEO\'s Stop');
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

test('claude adapter (P01S30): each sub-agent keeps its own steps and report, apart from the reply; nested ones under their parent; within bounds', async () => {
  // Cut from three recorded runs (Claude Code 2.1.352, 2026-12-21): F in the foreground, B in the background, and C that
  // F started, as the second run's nested sub-agent was. F hands its report back with a tool, as both did when the CLI ran
  // under Harness (its sessions take messages). Ids, words and the order of events are the CLI's own.
  const F = 'af91a1dedaad1bbd4';
  const B = 'a7c2bb8550007ec34';
  const C = 'adc75d1e877fef232';
  const sub = (parent: string, agent: string, type: 'assistant' | 'user', content: object[], uuid?: string) => ({
    type,
    message: { role: type, content },
    parent_tool_use_id: parent,
    agent_id: agent,
    ...(uuid && { uuid }),
  });
  const lines = [
    { type: 'system', subtype: 'init', session_id: 'S1', model: 'claude-haiku-5-5' },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tF', name: 'Agent', input: { description: 'Count and list .ts files in agents dir', subagent_type: 'Explore', prompt: 'Count the .ts files.' } }] }, parent_tool_use_id: null },
    { type: 'system', subtype: 'task_started', task_id: F, tool_use_id: 'tF', description: 'Count and list .ts files in agents dir', subagent_type: 'Explore', is_backgrounded: false, spawn_depth: 1, task_type: 'local_agent', prompt: 'Count the .ts files.' },
    sub('tF', F, 'user', [{ type: 'text', text: 'Count the .ts files.' }]),
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tB', name: 'Agent', input: { description: 'Count .tsx files in webview components', run_in_background: true } }] }, parent_tool_use_id: null },
    { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: B, task_type: 'local_agent', subagent_type: 'Explore', description: 'Count .tsx files in webview components' }] },
    { type: 'system', subtype: 'task_started', task_id: B, tool_use_id: 'tB', description: 'Count .tsx files in webview components', subagent_type: 'Explore', is_backgrounded: true, spawn_depth: 1, task_type: 'local_agent', prompt: 'Count the .tsx files.' },
    { type: 'user', message: { content: [{ tool_use_id: 'tB', type: 'tool_result', content: 'Async agent launched successfully.' }] }, parent_tool_use_id: null },
    { type: 'system', subtype: 'task_progress', task_id: F, tool_use_id: 'tF', description: 'Finding *.ts', usage: { total_tokens: 25138, tool_uses: 1, duration_ms: 1275 }, last_tool_name: 'Glob' },
    sub('tF', F, 'assistant', [{ type: 'tool_use', id: 'g1', name: 'Glob', input: { pattern: '*.ts', path: 'src/core/agents' } }]),
    sub('tF', F, 'user', [{ tool_use_id: 'g1', type: 'tool_result', content: 'src\\core\\agents\\claude.ts' }]),
    sub('tF', F, 'assistant', [{ type: 'tool_use', id: 'tC', name: 'Agent', input: { description: 'Count .ts files in src/core/agents' } }]),
    { type: 'system', subtype: 'task_started', task_id: C, tool_use_id: 'tC', parent_task_id: F, description: 'Count .ts files in src/core/agents', subagent_type: 'Explore', is_backgrounded: false, spawn_depth: 2, task_type: 'local_agent', prompt: 'Count them.' },
    sub('tB', B, 'assistant', [{ type: 'thinking', thinking: '', signature: 'x' }]),
    sub('tB', B, 'assistant', [{ type: 'tool_use', id: 'g2', name: 'Glob', input: { pattern: '**/*.tsx' } }]),
    sub('tB', B, 'user', [{ tool_use_id: 'g2', type: 'tool_result', content: 'src\\webview\\components\\Looks.tsx' }]),
    sub('tB', B, 'assistant', [{ type: 'text', text: '18' }], 'd53bbf59-de26-47c3-ba93-3113d32a00d6'),
    { type: 'system', subtype: 'task_updated', task_id: B, patch: { status: 'completed', end_time: 1797842427766 } },
    { type: 'system', subtype: 'task_notification', task_id: B, tool_use_id: 'tB', status: 'completed', summary: '18', summary_is_report: true, report_message_uuids: ['d53bbf59-de26-47c3-ba93-3113d32a00d6'], usage: { total_tokens: 25662, tool_uses: 1, duration_ms: 2136 } },
    { type: 'system', subtype: 'task_updated', task_id: C, patch: { status: 'completed' } },
    { type: 'system', subtype: 'task_notification', task_id: C, tool_use_id: 'tC', status: 'completed', summary: '11', report_message_uuids: ['96a94c16-fd58-4f3b-9486-dbb8c1d2111b'], usage: { total_tokens: 27147, tool_uses: 1 } },
    sub('tF', F, 'user', [{ tool_use_id: 'tC', type: 'tool_result', content: '11' }]),
    sub('tF', F, 'assistant', [{ type: 'tool_use', id: 'h1', name: 'SubagentHandback', input: { message: '11 .ts files directly in `src/core/agents`' } }]),
    sub('tF', F, 'user', [{ tool_use_id: 'h1', type: 'tool_result', content: '{"success":true,"message":"Report delivered to your caller."}' }]),
    { type: 'system', subtype: 'task_updated', task_id: F, patch: { status: 'completed', end_time: 1797842427771 } },
    {
      type: 'system', subtype: 'task_notification', task_id: F, tool_use_id: 'tF', status: 'completed',
      summary: 'This agent\'s report was delivered to you as a message from "af91a1dedaad1bbd4" (its SubagentHandback call). Read it there; it is not repeated here.\n',
      usage: { total_tokens: 27332, tool_uses: 1, duration_ms: 2678 }, handback: 'send', handback_report: { text: '11 .ts files directly in `src/core/agents`', toolUseId: 'h1' },
    },
    { type: 'user', message: { content: [{ tool_use_id: 'tF', type: 'tool_result', content: '11 .ts files' }] }, parent_tool_use_id: null },
    { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: '11 and 18' }] }, parent_tool_use_id: null },
    { type: 'result', subtype: 'success', result: '11 and 18', session_id: 'S1', usage: { input_tokens: 4, output_tokens: 602 } },
  ];
  const fixture = join(mkdtempSync(join(tmpdir(), 'harness-sub-')), 'subagents.jsonl');
  writeFileSync(fixture, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const events: AgentEvent[] = [];
  const out = await new ClaudeAdapter(() => fakeCli(fixture)).run({ prompt: 'x', cwd: tmpdir(), autonomy: 'readonly', inbox: {} }, (e) => events.push(e), new AbortController().signal);
  assert.ok(out.ok, out.error);
  assert.equal(events.flatMap((e) => (e.kind === 'text' ? [e.delta] : [])).join(''), '11 and 18', "the sub-agents' words stay out of the reply");
  assert.deepEqual(events.flatMap((e) => (e.kind === 'tool' ? [e.name] : [])), ['Agent', 'Agent'], 'and so do their tools');

  const run = { parts: [] } as unknown as ChatMessage;
  for (const e of events) if (e.kind === 'subagent') mergeSubagent(run, e);
  const shown = (id: string) => {
    const x = run.subagents!.find((y) => y.id === id)!;
    return [x.parent, x.agentType, x.description, x.prompt, !!x.background, x.status, x.steps?.map((y) => (y.type === 'tool' ? `${y.name}:${y.status}` : y.text)), x.report, x.tools, x.tokens];
  };
  assert.deepEqual(run.subagents!.map((x) => x.id), [F, B, C]);
  assert.deepEqual(shown(F), [undefined, 'Explore', 'Count and list .ts files in agents dir', 'Count the .ts files.', false, 'completed', ['Glob:ok', 'Agent:ok'], '11 .ts files directly in `src/core/agents`', 1, 27332], 'the report it handed back, once, not the pointer to it');
  assert.deepEqual(shown(B), [undefined, 'Explore', 'Count .tsx files in webview components', 'Count the .tsx files.', true, 'completed', ['Glob:ok'], '18', 1, 25662], 'the report once, though written first as text');
  assert.deepEqual(shown(C), [F, 'Explore', 'Count .ts files in src/core/agents', 'Count them.', false, 'completed', undefined, '11', 1, 27147], 'under the sub-agent that started it, without steps of its own');

  // Bounds: the start of the prompt, the latest steps and text; an end once reported stays, its report still comes.
  const long = { parts: [] } as unknown as ChatMessage;
  const up = (update: Extract<AgentEvent, { kind: 'subagent' }>['update']) => mergeSubagent(long, { kind: 'subagent', id: 'L', update });
  up({ type: 'start', prompt: 'p'.repeat(4100) });
  for (let i = 0; i < SUBAGENT_STEPS + 100; i++) up({ type: 'tool', toolId: `t${i}`, name: 'Read' });
  up({ type: 'tool_done', toolId: `t${SUBAGENT_STEPS + 99}`, ok: false });
  up({ type: 'text', text: 'a'.repeat(SUBAGENT_TEXT_CHARS - 5) });
  up({ type: 'text', text: 'b'.repeat(10) });
  const L = long.subagents![0];
  // The last message may yet be the report: it doesn't count until the end.
  assert.deepEqual([L.prompt!.length, L.promptCut, L.steps!.length, L.stepsCut, L.textCut], [4000, 100, SUBAGENT_STEPS + 1, 101, undefined]);
  up({ type: 'end', status: 'stopped' });
  assert.deepEqual([L.steps!.length, L.stepsCut, L.textCut], [SUBAGENT_STEPS, 102, 5], 'it was not: it counts at the end');
  assert.deepEqual(L.steps!.slice(-3).map((y) => (y.type === 'tool' ? y.status : y.text.length)), ['error', SUBAGENT_TEXT_CHARS - 10, 10]);
  up({ type: 'end', status: 'completed', report: 'Done.' });
  assert.deepEqual([L.status, L.report, L.steps!.filter((y) => y.type === 'tool' && y.status === 'running').length], ['stopped', 'Done.', 0]);

  // A report never pushes out the steps before it, written as text or handed back (Shiori's three cases).
  const kept = (work: (up: (u: Extract<AgentEvent, { kind: 'subagent' }>['update']) => void) => void) => {
    const m = { parts: [] } as unknown as ChatMessage;
    work((update) => mergeSubagent(m, { kind: 'subagent', id: 'K', update }));
    const x = m.subagents![0];
    return [x.steps!.filter((y) => y.type === 'tool').length, x.steps!.reduce((n, y) => n + (y.type === 'text' ? y.text.length : 0), 0), x.stepsCut ?? 0, x.textCut ?? 0, x.report?.length];
  };
  const tools = (up: (u: Extract<AgentEvent, { kind: 'subagent' }>['update']) => void) => {
    for (let i = 0; i < SUBAGENT_STEPS; i++) up({ type: 'tool', toolId: `k${i}`, name: 'Read' });
  };
  assert.deepEqual(kept((up) => (tools(up), up({ type: 'text', text: 'ok', uuid: 'r' }), up({ type: 'end', status: 'completed', report: 'ok', reportIds: ['r'] }))), [SUBAGENT_STEPS, 0, 0, 0, 2]);
  assert.deepEqual(kept((up) => (tools(up), up({ type: 'report', text: 'ok' }), up({ type: 'end', status: 'completed', report: 'ok' }))), [SUBAGENT_STEPS, 0, 0, 0, 2]);
  assert.deepEqual(
    kept((up) => {
      for (let i = 0; i < 4; i++) up({ type: 'text', text: 'w'.repeat(SUBAGENT_TEXT_CHARS / 4), uuid: `w${i}` });
      up({ type: 'text', text: 'ok', uuid: 'r' });
      up({ type: 'end', status: 'completed', report: 'ok', reportIds: ['r'] });
    }),
    [0, SUBAGENT_TEXT_CHARS, 0, 0, 2],
  );
  const big = 'z'.repeat(SUBAGENT_TEXT_CHARS + 500);
  assert.deepEqual(kept((up) => (up({ type: 'text', text: 'w'.repeat(400), uuid: 'w' }), up({ type: 'text', text: big, uuid: 'r' }), up({ type: 'end', status: 'completed', report: big, reportIds: ['r'] }))), [0, 400, 0, 0, big.length]);

  // A member's new batch: its earlier ones keep their list and reports only.
  const conv = newConversation();
  const older = { ...structuredClone(run), id: 'o', agent: 'claude' } as ChatMessage;
  const other = { ...structuredClone(run), id: 'x', agent: 'codex' } as ChatMessage;
  const newer = { id: 'n', agent: 'claude', parts: [] } as unknown as ChatMessage;
  conv.messages.push(older, other, newer);
  pruneSubagents(conv, newer);
  assert.deepEqual(older.subagents!.map((x) => [x.description, x.report, x.prompt, x.steps]), run.subagents!.map((x) => [x.description, x.report, undefined, undefined]));
  assert.deepEqual(other.subagents, run.subagents, "another member's stay whole");

  // The card shows the latest batch until another starts: a reply after it that started none leaves it (D1).
  const after = { id: 'a', agent: 'claude', parts: [] } as unknown as ChatMessage;
  assert.equal(latestSubagents([older, other, after], 'claude'), older.subagents);
  assert.equal(latestSubagents([older, other, after], 'gemini'), undefined);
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
        onEvent({ kind: 'subagent', id: 'SC', update: { type: 'start', description: 'Read the logs' } });
        onEvent({ kind: 'subagent', id: 'SD', update: { type: 'start', description: 'Watch the build', background: true } });
        await new Promise<void>((r) => signal.addEventListener('abort', () => r()));
        return { ok: false, text: '', sessionId: 'S1' };
      }
      onEvent({ kind: 'tool', id: 't1', name: 'PowerShell', detail: 'Run the tests' });
      onEvent({ kind: 'subagent', id: 'SA', update: { type: 'start', description: 'Look around', prompt: 'Look.' } });
      onEvent({ kind: 'subagent', id: 'SA', update: { type: 'tool', toolId: 's1', name: 'Read' } });
      await step();
      onEvent({ kind: 'subagent', id: 'SA', update: { type: 'end', status: 'completed', report: 'Seen.' } });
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
  assert.deepEqual(runs()[0].subagents!.map((x) => [x.status, x.report]), [['completed', 'Seen.']]);
  const saved = structuredClone(orch.conversation);
  // Saved while its sub-agent worked: reopened, how it ended is no longer known (P01S30 D7).
  const seen = saved.messages.find((m) => m.agent === 'claude')!.subagents![0];
  Object.assign(seen, { status: 'running', report: undefined, endedAt: undefined });
  seen.steps![0] = { type: 'tool', id: 's1', name: 'Read', status: 'running' };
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
  assert.deepEqual(runs()[0].subagents!.map((x) => [x.status, x.steps?.map((y) => y.type === 'tool' && y.status), x.endedAt]), [['unknown', ['stopped'], undefined]]);
  // Reopened a day later, it has no time to show rather than a day of work (P01S30 D7).
  assert.equal(subagentTime(runs()[0].subagents![0], Date.now() + 86_400_000), undefined);
  assert.equal(subagentTime({ id: 's', status: 'stopped', startedAt: 1000, endedAt: 4000 }, 9e12), 3000);
  assert.equal(subagentTime({ id: 's', status: 'running', startedAt: 1000 }, 6000), 5000);
  assert.deepEqual([orch.backgroundRunning(), runs()[0].turnEnded], [{}, undefined]);

  // Stopped while a task runs: the task ends with the process; the retry carries the work on.
  const second = orch.send('@claude start the slow tests', prefs);
  await until(() => orch.backgroundRunning().claude === 1);
  orch.stop();
  await second;
  const stopped = runs().at(-1)!;
  assert.deepEqual([stopped.status, stopped.background![0].status], ['stopped', 'stopped']);
  assert.deepEqual(stopped.subagents!.map((x) => [x.id, x.status]), [['SC', 'stopped'], ['SD', 'stopped']], 'all of them stop with the process');
  assert.deepEqual(runs()[0].subagents!.map((x) => [x.description, x.prompt, x.steps]), [['Look around', undefined, undefined]], 'the earlier batch keeps its list only');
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

  // Runs a crash cut off, as load() leaves them (P01S13): retried as interrupted, the plan as well.
  for (const cut of [plan, stopped]) {
    cut.interrupted = true;
    await orch.rerun(cut.id, cut === plan ? team : prefs, false);
    const retried = orch.conversation.messages.filter((m) => m.agent && m.status === 'done').at(-1)!;
    assert.equal(retried.route?.reason, t().reasons.retryInterrupted);
    assert.ok(asked.at(-1)!.prompt.includes(prompts().retryInterrupted), 'told it was cut off, not stopped');
  }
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
log({action, name, pid:process.pid, cfg, home:process.env.OPENCODE_CONFIG_DIR, limited:process.env.OPENCODE_DISABLE_PROJECT_CONFIG});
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
    if(mode==='text-lost'||mode.startsWith('job-drop')) return process.exit(2);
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
// Harness picks the port itself, as OpenCode's own pick (--port 0) may be one fetch refuses; listen where it says.
const port=Number(process.argv[process.argv.indexOf('--port')+1]);
if(!port)process.exit(4);
server.listen(port,'127.0.0.1',()=>{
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
  const marker = join(dir, 'A.active');
  const writer = new Writer(marker, () => {});
  const a = writer.run(() => start('A')), b = start('B');
  await eventually(() => a.cards.length === 1 && b.cards.length === 1, 'two live cards');
  assert.deepEqual(a.cards, ['A']);
  assert.deepEqual(b.cards, ['B']);
  const active = JSON.parse(readFileSync(marker, 'utf8'));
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
  assert.match(a.trace().find((x) => x.input)!.input, /\[Harness\] Tools on offer: question/);
  assert.equal(a.inbox.writeMember, undefined);
  const serve = a.trace().find((x) => x.action === 'serve');
  assert.deepEqual(active, [process.pid, serve.pid]);
  await eventually(() => readFileSync(marker, 'utf8') === JSON.stringify([process.pid]), 'private server exits');
  writer.close();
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
  for (const name of ['job-drop-once', 'job-drop-last', 'job-drop-ordinary']) {
    const job = start(name, { once: name !== 'job-drop-ordinary' });
    const outcome = await job.result;
    assert.equal(outcome.ok, false);
    assert.ok(!outcome.unsent, 'a dropped receipt is not proof that the prompt was never sent');
    assert.equal(job.trace().filter(x => x.input || x.action === 'run').length, 1);
  }
  const offline = start('no-service-job', { once: true });
  assert.equal((await offline.result).unsent, true);
  assert.equal(offline.trace().filter(x => x.input || x.action === 'run').length, 0);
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

  // Replay A through the session to check the relative positions of both streamed blocks and the form.
  registerMembers([{ id: 'maid', label: 'Maid' }], mentionTaken);
  ctx.after(() => registerMembers([]));
  const { session, conv, send, adapters } = memberSession('readonly', true);
  const oc = new OpenCodeAdapter('maid', () => ({ path: bin, home: dir, cliAgents: { readonly: 'maid' }, maxSeconds: 12 }));
  adapters.maid.run = (req, emit, signal) => oc.run({ ...req, cwd: join(dir, 'A'), model: 'lmstudio/qwen' }, emit, signal);
  conv.sessions.maid = { id: 'ses_A', seen: -1 };
  const job = send('@maid test');
  const msg = conv.messages[1];
  await eventually(() => !!msg.questions || msg.status === 'error', 'native OpenCode card');
  const card = msg.questions![0];
  session.orch.questions.answer(card.id, { answers: { 0: { options: [], text: 'green' } } });
  await job;
  assert.equal(card.status, 'answered');
  const rows = coreRows(JSON.parse(JSON.stringify([msg])));
  assert.equal(rows[0].piece?.card, card.id);
  assert.deepEqual(rows[0].piece?.parts[0], { type: 'text', text: 'Before tool' });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.at(-1)?.piece?.parts.at(-1), { type: 'text', text: 'OK-A' });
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
    assert.match(calls[0].req.systemPrompt!, /\n- Maid \(maid, can be asked\)\n/);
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

test('native commands: what counts as a command, and what each CLI lists (P01S16C01)', () => {
  assert.deepEqual(parseNativeCommand('@claude /compact'), { mention: 'claude', name: 'compact', args: '' });
  assert.deepEqual(parseNativeCommand('  @Codex /agents-echo say hi\nplease '), { mention: 'Codex', name: 'agents-echo', args: 'say hi\nplease' });
  assert.deepEqual(parseNativeCommand('@claude /plugin:skill-name'), { mention: 'claude', name: 'plugin:skill-name', args: '' });
  assert.deepEqual(parseNativeCommand('@claude /__remote-workflow'), { mention: 'claude', name: '__remote-workflow', args: '' });
  // A bare slash waits in the menu; a command without a member still counts, so the composer can ask for one.
  assert.deepEqual(parseNativeCommand('@claude /'), { mention: 'claude', name: '', args: '' });
  assert.deepEqual(parseNativeCommand('/compact keep the to-dos'), { mention: undefined, name: 'compact', args: 'keep the to-dos' });
  // Paths and slashes elsewhere stay text.
  for (const text of ['@claude /src/app.ts is broken', '/src/app.ts', '@claude look at /etc', 'see @claude /compact', '@claude //x', '@Maid /摘要/x']) {
    assert.equal(parseNativeCommand(text), undefined, text);
  }
  // A name in any script reads back as the command the menu offered (P01S16C02); one it can't read isn't offered to pick.
  assert.deepEqual(parseNativeCommand('@Maid /摘要 今天'), { mention: 'Maid', name: '摘要', args: '今天' });
  assert.deepEqual(COMMAND_QUERY.exec('@Maid /摘')?.slice(1), ['Maid', '摘']);
  assert.deepEqual(['one', 'review-diff', '摘要', 'plugin:x', 'two words', 'a/b', ''].map(commandName), [true, true, true, true, false, false, false]);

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
  const sent: string[] = [];
  const compacts: string[] = [];
  let hold = Promise.resolve();
  let commandHold = Promise.resolve();
  const fake = (id: AgentId): AgentAdapter => ({
    id,
    detect: async () => ({ id, installed: true }),
    run: async (req) => {
      runs.push(`${id} ${req.sessionId ?? 'new'} ${req.native ? '/' + req.native.name : 'prompt'}`);
      sent.push(req.prompt);
      if (req.native) await commandHold;
      if (req.native && req.sessionId === 'lost') return { ok: false, text: '', error: 'No conversation found with session ID: lost' };
      return { ok: true, text: 'ok', sessionId: req.sessionId ?? `${id}-new` };
    },
    listCommands: async () => [],
    compact: async (req) => {
      compacts.push(req.sessionId);
      await hold;
      return { ok: true, before: 900, after: 40 };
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

  // Sent ahead while only a compaction ran (P01S04 D6): read right after it, in the compacted session. The member card
  // shows the size after compacting against the window it knew.
  let free!: () => void;
  hold = new Promise<void>((r) => (free = r));
  orch.load({ ...chat('h'), sessions: { claude: { id: 'h', seen: -1, context: { used: 900, limit: 1000, estimated: true } } } });
  const compacting = orch.nativeCommand('@claude /compact', 'claude', 'compact', '', async () => compact, prefs);
  for (let i = 0; i < 200 && compacts.at(-1) !== 'h'; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(orch.hang('f1', 'and then the tests', 'claude', Date.now()), 'hangs under the compaction');
  free();
  await compacting;
  assert.equal(runs.at(-1), 'claude h prompt');
  // Nothing follows a compaction: the reply to what was sent meanwhile is the user's to go on from (P01S27 D4).
  assert.ok(sent.at(-1)!.split('\n').includes(PREDICT_TRIGGER) && orch.conversation.messages.at(-1)!.predict);
  assert.deepEqual(orch.conversation.followups ?? [], []);
  assert.deepEqual(orch.conversation.sessions.claude!.context, { used: 40, limit: 1000 });
  // The same after a command that ran as a turn.
  let go!: () => void;
  commandHold = new Promise<void>((r) => (go = r));
  orch.load(chat('n'));
  const greeting = orch.nativeCommand('@claude /greet', 'claude', 'greet', '', async () => greet, prefs);
  for (let i = 0; i < 200 && runs.at(-1) !== 'claude n /greet'; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(orch.hang('g1', 'and then the docs', 'claude', Date.now()), 'hangs under the command');
  go();
  await greeting;
  assert.equal(runs.at(-1), 'claude n prompt');
  assert.ok(sent.at(-1)!.split('\n').includes(PREDICT_TRIGGER) && orch.conversation.messages.at(-1)!.predict);

  // Stopped on its own while the CLI lists its commands, or while it compacts (P01S25C01): what was sent before goes back
  // to the input, what is sent after is read in the same session. Stop for everything starts nothing, as before.
  for (const [during, all] of [['lookup', false], ['compact', false], ['lookup', true], ['compact', true]] as const) {
    const id = `${during}-${all}`;
    const before = runs.length;
    hold = new Promise<void>((r) => (free = r));
    orch.load(chat(id));
    const command = orch.nativeCommand('@claude /compact', 'claude', 'compact', '', async () => (during === 'lookup' && (await hold), compact), prefs);
    for (let i = 0; i < 200 && during === 'compact' && compacts.at(-1) !== id; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(orch.hang('f1', 'before', 'claude', Date.now()));
    orch.stopRuns([reply().id]);
    assert.ok(orch.hang('f2', 'after', 'claude', Date.now()));
    if (all) orch.stop();
    free();
    await command;
    assert.equal(reply().status, 'stopped');
    assert.deepEqual(runs.slice(before), all ? [] : [`claude ${id} prompt`], id);
    assert.deepEqual(orch.conversation.followups?.map((f) => [f.text, f.back]), all ? [['before', true], ['after', true]] : [['before', true]], id);
  }
});

test('native commands (P01S16C02): Gemini lists over ACP without a prompt, compacts only in silence, and sends commands as typed', async () => {
  // Which of agy's commands run: its own two, and skills the user or the workspace installed (D1).
  const home = mkdtempSync(join(tmpdir(), 'harness-agy-home-'));
  const ws = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  for (const f of [join(home, '.gemini/config/skills/mine/SKILL.md'), join(home, '.gemini/config/plugins/p/skills/plug/SKILL.md'), join(ws, '.agents/skills/proj/SKILL.md')]) {
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, '---\nname: x\n---\n');
  }
  assert.deepEqual(
    ['compact', 'usage', 'mine', 'plug', 'proj', 'goal', 'schedule', 'run-workflow', 'brand-new', '..', 'constructor'].map((n) => geminiCommandKind(n, ws, home)),
    ['compact', 'query', 'prompt', 'prompt', 'prompt', 'builtin', 'builtin', 'builtin', 'builtin', 'builtin', 'builtin'],
  );

  const fake = fakeAcp({
    commands: [{ name: 'goal', description: 'Run until done.' }, { name: 'compact', description: 'Compact the conversation now.' }, { name: 'proj', description: 'Project skill' }, { name: 'usage', description: 'Show usage' }],
    turns: [
      // agy 1.6.1 compacting: not a word, one usage update, end_turn.
      [{ update: { sessionUpdate: 'usage_update', used: 15293, size: 1048576 } }, { reply: { stopReason: 'end_turn', usage: usage(3474, 537) } }],
      // A line it doesn't take for a command reaches the model, which answers: end_turn as well.
      [said('`/compact` is not a known command.'), { reply: { stopReason: 'end_turn' } }],
      [said('⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 32h18m20s.'), { reply: { stopReason: 'end_turn' } }],
      [said('Skill ran'), { reply: { stopReason: 'end_turn', usage: usage(10, 2) } }],
    ],
  });
  const gemini = new GeminiAdapter(() => fake.bin);
  const listed = await gemini.listCommands(ws);
  assert.deepEqual(listed.map((c) => [c.name, c.kind]), [['goal', 'builtin'], ['compact', 'compact'], ['proj', 'prompt'], ['usage', 'query']]);
  assert.deepEqual(fake.log().filter((m) => m.method).map((m) => m.method), ['initialize', 'session/new', 'session/close'], 'no prompt, and the session is closed');
  // A CLI stuck while starting up still lets the list give up in time.
  const mute = join(ws, 'mute.js');
  writeFileSync(mute, 'process.stdin.on("data", () => {});');
  const t0 = Date.now();
  assert.equal(await readAcpCommands({ binary: process.execPath, args: [mute], cwd: ws, log: nullLogger, timeoutMs: 300 }), undefined);
  assert.ok(Date.now() - t0 < 5000);

  // D2: done only in silence; an answer or a quota notice is a failure, not a compaction.
  const signal = new AbortController().signal;
  const compact = () => gemini.compact({ sessionId: 'S-a', cwd: ws, model: 'gemini-4-argon-low' }, signal);
  const before = fake.log().length;
  assert.deepEqual(await compact(), { ok: true });
  const first = fake.log().slice(before);
  assert.deepEqual(first[0].start, ['acp'], 'no tool is approved while compacting');
  assert.equal(first.find((m) => m.method === 'session/resume').params.sessionId, 'S-a');
  assert.equal(first.find((m) => m.method === 'session/prompt').params.prompt[0].text, '/compact');
  assert.deepEqual(await compact(), { ok: false, error: t().commands.notCompacted('Gemini', '`/compact` is not a known command.') });
  const quota = await compact();
  assert.equal(quota.ok, false);
  assert.match(quota.error!, /quota reached/);

  // A command goes as typed, without the brief, over ACP at full access and in print mode below it.
  assert.ok((await gemini.run({ prompt: 'x', cwd: ws, autonomy: 'full', systemPrompt: 'BRIEF', native: { name: 'proj', args: 'go' } }, () => {}, signal)).ok);
  assert.equal(fake.log().filter((m) => m.method === 'session/prompt').at(-1).params.prompt[0].text, '/proj go');
  const printed = () => fake.log().filter((m) => m.print).at(-1).print as string[];
  await gemini.run({ prompt: 'x', cwd: ws, autonomy: 'readonly', native: { name: 'proj', args: 'go' } }, () => {}, signal);
  assert.equal(printed()[1], '/proj go');
  assert.ok(printed().includes('--settings') && !printed().includes('--disable-slash-commands'), 'the read-only rules stay, slash commands are on');
  await gemini.run({ prompt: 'x', cwd: ws, autonomy: 'readonly' }, () => {}, signal);
  assert.ok(printed().includes('--disable-slash-commands'), 'an ordinary message keeps them off');
  // /usage: print mode even at full access, in no conversation, lined up.
  const quotaRun = await gemini.run({ prompt: 'x', cwd: ws, autonomy: 'full', sessionId: 'S-a', native: { name: 'usage', args: '' } }, () => {}, signal);
  assert.equal(printed()[1], '/usage');
  assert.ok(!printed().includes('--conversation'));
  assert.equal(quotaRun.text, '```\nGemini Models\tWeekly Limit Remaining\t91%\n```');
});

test('native commands (P01S16C02): the access the picker shows, and the standing rules after a compaction or a command that opened the session', async () => {
  const runs: { autonomy: Autonomy; news: string; native?: string }[] = [];
  const compacts: Autonomy[] = [];
  const looked: Autonomy[] = [];
  let discussion: Autonomy = 'readonly';
  const fake = (id: AgentId, standing?: object): AgentAdapter => ({
    id,
    ...(standing && { standing }),
    detect: async () => ({ id, installed: true }),
    run: async (req) => {
      runs.push({ autonomy: req.autonomy, news: req.turn?.news ?? '', native: req.native?.name });
      return { ok: true, text: 'ok', sessionId: req.sessionId ?? `${id}-new` };
    },
    listCommands: async () => [],
    compact: async (req) => (compacts.push(req.autonomy), { ok: true }),
  });
  const orch = new Orchestrator({
    // Claude takes the standing rules apart from the conversation; this Gemini only in it.
    adapters: { claude: fake('claude', {}), codex: fake('codex', {}), gemini: fake('gemini') },
    router,
    log: nullLogger,
    cwd: () => tmpdir(),
    available: () => ['claude', 'gemini'],
    limits: () => ({}),
    onLimits: () => {},
    onExhausted: () => {},
    onRunEnd: () => {},
    onChange: () => {},
    onSettled: () => {},
    maxIterations: () => 5,
    hasQueued: () => false,
    maxHandoffs: () => 0,
    discussionAutonomy: () => discussion,
  });
  const command = (kind: NativeCommand['kind']) => async (autonomy: Autonomy) => {
    looked.push(autonomy);
    return { command: { name: kind === 'compact' ? 'compact' : 'mine', description: '', kind } as NativeCommand };
  };
  const prefs = (mode: Prefs['mode'], autonomy: Autonomy): Prefs => ({ mode, profile: 'balanced', autonomy, autopilot: false });

  // D0: in brainstorm mode the list, the run and a compaction all use the brainstorm access the picker shows.
  for (const [mode, own, shown, used] of [['brainstorm', 'full', 'readonly', 'readonly'], ['brainstorm', 'readonly', 'full', 'full'], ['auto', 'full', 'readonly', 'full']] as const) {
    discussion = shown;
    orch.load({ ...newConversation(), sessions: { claude: { id: 'c', seen: -1 } as AgentSession } });
    await orch.nativeCommand('@claude /mine', 'claude', 'mine', '', command('prompt'), prefs(mode, own));
    await orch.nativeCommand('@claude /compact', 'claude', 'compact', '', command('compact'), prefs(mode, own));
    assert.deepEqual([looked.splice(0), runs.at(-1)!.autonomy, compacts.at(-1)], [[used, used], used, used], `${mode}: chat ${own}, picker ${shown}`);
  }

  // D3: after a compaction this Gemini hears the standing rules again, once.
  const p = prefs('auto', 'full');
  const say = async (text: string) => (await orch.send(text, p), runs.at(-1)!);
  orch.load(newConversation());
  await say('@Gemini one');
  assert.equal((await say('@Gemini two')).news, '');
  await orch.nativeCommand('@gemini /compact', 'gemini', 'compact', '', command('compact'), p);
  assert.equal(orch.conversation.sessions.gemini!.rules, undefined);
  assert.ok((await say('@Gemini three')).news, 'told again after the compaction');
  assert.equal((await say('@Gemini four')).news, '', 'and only once');
  // A command that opens the session is only the command: the first message after it tells the rules, the next doesn't.
  orch.load(newConversation());
  await orch.nativeCommand('@gemini /mine', 'gemini', 'mine', '', command('prompt'), p);
  assert.equal(runs.at(-1)!.native, 'mine');
  assert.ok((await say('@Gemini after')).news);
  assert.equal((await say('@Gemini again')).news, '');
  // Claude gets them along with the command, as before.
  orch.load(newConversation());
  await orch.nativeCommand('@claude /mine', 'claude', 'mine', '', command('prompt'), p);
  assert.equal((await say('@Claude after')).news, '');
});

test('native commands (P01S16C02): OpenCode lists once the list settles, runs commands on its server without question tools, claims only its own reply, and compacts by the compaction it started', async (ctx) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-oc-cmd-'));
  const bin = join(dir, 'cli');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('node:fs'), http = require('node:http');
const [action] = process.argv.slice(2);
const mode = fs.readFileSync('mode', 'utf8');
const log = (x) => fs.appendFileSync('trace', JSON.stringify(x) + '\\n');
log({ action, limited: process.env.OPENCODE_DISABLE_PROJECT_CONFIG, cfg: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}') });
if (action === 'debug') return console.log('[{"id":"maid"},{"id":"plan"}]');
if (action === 'session') return console.log('{}');
if (action !== 'serve') process.exit(1);
const id = 'ses_x';
let lists = 0;
// Model A and the build agent until changed.
const session = { id, agent: 'maid', model: { providerID: 'lm', id: 'a' }, location: { directory: process.cwd() } };
// A session that was given permissions of its own isn't one Harness set up.
if (mode === 'compact-perm') session.permissions = [{ action: 'bash', resource: '*', effect: 'allow' }];
// Newest first, as the server answers order=desc. An earlier turn has ended.
const messages = [{ type: 'idle', id: 'm0', outcome: 'succeeded' }];
// 2.6.6, seen live: a stopped turn leaves its message without an idle, and a model change is noted after one.
if (mode.startsWith('stopped')) messages.unshift({ type: 'user', id: 'u0', text: 'cut short' });
if (mode.startsWith('noted')) messages.unshift({ type: 'model-switched', id: 'n0' });
const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : null;
  if (!req.headers.authorization) return res.writeHead(401).end();
  const path = req.url.split('?')[0].slice(5);
  const send = (data) => res.end(JSON.stringify({ data }));
  // 2.6.6 fills the list in after it starts.
  if (path === 'command') return send(++lists < 2 ? [] : lists < 4 ? [{ name: 'init' }] : [{ name: 'init', description: 'guided AGENTS.md setup' }, { name: 'one', description: 'From command' }]);
  if (path === 'agent') return send([{ id: 'maid' }, { id: 'plan' }]);
  if (path === 'session/active') return send(mode.startsWith('running') ? { [id]: { type: 'running' } } : {});
  if (path === 'session/' + id) return send(session);
  const url = path.slice(('session/' + id + '/').length);
  if (url === 'inbox') return send(mode.startsWith('busy') ? [{ id: 'queued' }] : []);
  if (url === 'agent' || url === 'model') {
    log({ [url]: body[url] });
    session[url] = body[url];
    return res.writeHead(204).end();
  }
  if (url === 'form' || url === 'permission') return send([]);
  if (url === 'message') {
    // The answer and the end of the work turn up one poll after what started them.
    if (messages[0].id === 'u1' && mode !== 'two') messages.unshift({ type: 'idle', id: 'm2', outcome: 'succeeded' }, { type: 'assistant', id: 'a1', time: { completed: 1 }, content: [{ type: 'text', text: 'ONE done' }] });
    // 2.6.6 records how the compaction went on it; the work after it may still end well (compact-fail).
    else if (messages[0].type === 'compaction') {
      const c = messages[0];
      if (mode === 'compact-fail') Object.assign(c, { status: 'failed', error: { type: 'provider', message: 'too small to compact' } });
      else if (mode !== 'compact-end') c.status = 'completed';
      messages.unshift(mode === 'compact-end' ? { type: 'idle', id: 'm3', outcome: 'interrupted' } : { type: 'idle', id: 'm3', outcome: 'succeeded' });
    }
    return send(messages);
  }
  if (url === 'command') {
    log({ command: body });
    if (body.name === 'nope') return res.writeHead(404).end(JSON.stringify({ _tag: 'CommandNotFoundError', command: 'nope', message: 'Command not found' }));
    if (body.name === 'gone') return res.writeHead(404).end(JSON.stringify({ _tag: 'SessionNotFoundError', sessionID: id, message: 'Session not found' }));
    if (body.name === 'where') return res.writeHead(404).end(JSON.stringify({ _tag: 'LocationNotFoundError', message: 'Location not found' }));
    messages.unshift({ type: 'user', id: 'u1', text: 'Say ONE ' + body.text });
    if (mode === 'two') messages.unshift({ type: 'user', id: 'u2', text: 'someone else' });
    return res.writeHead(204).end();
  }
  if (url === 'compact') {
    log({ compact: true });
    messages.unshift({ type: 'compaction', id: 'c1', status: 'running' });
    return send({ id: 'c1', sessionID: id, type: 'compaction', payload: {}, delivery: 'steer' });
  }
  if (url === 'prompt') log({ prompt: body });
  res.writeHead(404).end();
});
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
server.listen(port, '127.0.0.1', () => {
  console.log('server password private');
  console.log('server listening on http://127.0.0.1:' + server.address().port);
});
`,
  );
  chmodSync(bin, 0o755);
  if (process.platform === 'win32') writeFileSync(bin + '.cmd', '@node "%~dp0cli" %*\r\n');
  const oc = new OpenCodeAdapter('maid', () => ({ path: bin, home: dir, maxSeconds: 20 }));
  // Read-only runs as the plan agent.
  const planned = new OpenCodeAdapter('maid', () => ({ path: bin, home: dir, maxSeconds: 20, cliAgents: { readonly: 'plan' } }));
  const ac = new AbortController();
  ctx.after(() => ac.abort());
  const place = (name: string) => {
    const cwd = join(dir, name);
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'mode'), name);
    const trace = () => readFileSync(join(cwd, 'trace'), 'utf8').trim().split('\n').map((x) => JSON.parse(x));
    return { cwd, trace };
  };

  // D4: the list once it has settled, behind Harness's compact; the project's own config only at full access.
  const ro = place('list-ro');
  const listed = await oc.listCommands(ro.cwd, 'readonly');
  assert.deepEqual(listed.map((c) => [c.name, c.kind]), [['compact', 'compact'], ['init', 'prompt'], ['one', 'prompt']]);
  assert.equal(ro.trace().find((x) => x.action === 'serve').limited, '1');
  const full = place('list-full');
  await oc.listCommands(full.cwd, 'full');
  assert.equal(full.trace().find((x) => x.action === 'serve').limited, undefined);

  // D5: a command runs on the server, with no question tool, and its own reply is the answer.
  const run = (name: string, command: string, by = oc, model?: string) => {
    const at = place(name);
    const out = by.run({ prompt: 'x', cwd: at.cwd, sessionId: 'ses_x', autonomy: 'readonly', model, native: { name: command, args: 'hi' } }, () => {}, ac.signal);
    return { ...at, out };
  };
  const ok = run('ok', 'one');
  const done = await ok.out;
  assert.ok(done.ok, done.error);
  assert.equal(done.text, 'ONE done');
  assert.deepEqual(ok.trace().filter((x) => x.command).map((x) => x.command), [{ name: 'one', text: 'hi' }]);
  assert.equal(ok.trace().filter((x) => x.prompt).length, 0, 'nothing went as a prompt');
  const serve = ok.trace().find((x) => x.action === 'serve').cfg;
  assert.ok(serve.permissions.some((r: any) => r.action === 'question' && r.effect === 'deny'), 'questions are denied');
  assert.equal(JSON.stringify(serve).includes('harness_'), false, 'no teammate tools');
  // Not found, other work waiting, or a reply it can't tell as its own: said, and never sent again.
  const label = agentName('maid');
  const missing = run('missing', 'nope');
  assert.equal((await missing.out).error, t().commands.missing(label, 'nope'));
  assert.equal((await run('gone', 'gone').out).error, t().commands.sessionGone(label));
  assert.equal((await run('where', 'where').out).error, t().commands.refused(label, 'where', 'Location not found'));
  // Busy: turned down before the session's agent or model changes.
  const busy = run('busy', 'one', planned, 'lm/b');
  assert.equal((await busy.out).error, t().commands.pending(label));
  assert.deepEqual(busy.trace().filter((x) => x.command || x.agent || x.model), []);
  assert.equal((await run('running', 'one').out).error, t().commands.pending(label));
  // A stopped turn or a model change at the end of the list isn't work: the command runs, and its reply is its own.
  for (const name of ['stopped', 'noted']) assert.equal((await run(name, 'one').out).text, 'ONE done', name);
  const switched = run('switched', 'one', planned, 'lm/b');
  assert.ok((await switched.out).ok);
  assert.deepEqual(switched.trace().filter((x) => x.command || x.agent || x.model).map((x) => Object.keys(x)[0]), ['agent', 'model', 'command'], 'set, then run');
  const two = run('two', 'one');
  assert.equal((await two.out).error, t().commands.unclaimed(label, 'one'));
  assert.equal(two.trace().filter((x) => x.command).length, 1);

  // Compaction: by the record of the one it started, with the agent and model a turn would use, never on a busy session.
  const compact = (name: string) => {
    const at = place(name);
    return { ...at, out: planned.compact({ sessionId: 'ses_x', cwd: at.cwd, autonomy: 'readonly', model: 'lm/b' }, ac.signal) };
  };
  const compacted = compact('compact-ok');
  assert.deepEqual(await compacted.out, { ok: true });
  assert.deepEqual(compacted.trace().filter((x) => x.compact || x.agent || x.model), [{ agent: 'plan' }, { model: { providerID: 'lm', id: 'b' } }, { compact: true }]);
  assert.deepEqual(await compact('compact-fail').out, { ok: false, error: t().commands.compactFailed(label, 'too small to compact') }, 'failed, though the work after it ended well');
  assert.deepEqual(await compact('compact-end').out, { ok: false, error: t().commands.compactFailed(label, 'interrupted') });
  for (const name of ['stopped-compact', 'noted-compact']) assert.deepEqual(await compact(name).out, { ok: true }, name);
  const own = compact('compact-perm');
  assert.deepEqual(await own.out, { ok: false, error: t().commands.serverUnavailable(label) });
  assert.deepEqual(own.trace().filter((x) => x.compact), []);
  const busyCompact = compact('busy-compact');
  assert.deepEqual(await busyCompact.out, { ok: false, error: t().commands.pending(label) });
  assert.deepEqual(busyCompact.trace().filter((x) => x.compact || x.agent || x.model), []);
});

test('claude adapter (P01S31): a timer Claude sets keeps the run going, wakes it in the same box, takes the CEO’s words meanwhile, and is given up when it never goes off', async (ctx) => {
  // The stand-in answers the timer tools the way Claude Code 2.1.354 did. Its timers end with it once the input closes.
  const dir = mkdtempSync(join(tmpdir(), 'harness-timers-'));
  const bin = join(dir, 'cli');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const out = (o) => console.log(JSON.stringify(o));
const say = (t) => out({ type: 'assistant', message: { id: 'm-' + t, content: [{ type: 'text', text: t }] } });
const done = (t) => out({ type: 'result', subtype: 'success', result: t });
const init = () => out({ type: 'system', subtype: 'init', session_id: 'S1' });
let n = 0, mode = '';
const wakeup = (ms, reason) => {
  const id = 'w' + ++n;
  out({ type: 'assistant', message: { id: 'm-' + id, content: [{ type: 'tool_use', id, name: 'ScheduleWakeup', input: { delaySeconds: 1200, reason, prompt: 'check' } }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'Next wakeup scheduled' }] }, tool_use_result: { scheduledFor: Date.now() + ms, clampedDelaySeconds: 1200, wasClamped: false } });
};
const wakes = (ms, turn) => setTimeout(() => { out({ type: 'command_lifecycle', command_uuid: 'c' + n, state: 'started', wakeup_source: 'loop_wakeup' }); init(); turn(); }, ms);
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
rl.on('line', (l) => {
  const m = JSON.parse(l);
  if (m.type !== 'user') return;
  const text = m.message.content[0].text;
  init();
  if (!mode) {
    mode = text;
    wakeup(mode === 'lost' ? 1 : 300, 'Check the battery');
    say('Set.'); done('Set.');
    if (mode === 'loop') wakes(300, () => {
      say('Check 1.'); wakeup(300, 'Check it again'); done('Check 1.');
      wakes(300, () => { say('Check 2.'); done('Check 2.'); });
    });
    // Its woken turn takes in the first message written into it. It ends as the second comes, which the next turn reads.
    if (mode === 'talk') wakes(400, () => say('Check 1.'));
    return;
  }
  if (text === 'now') { out({ type: 'user', message: m.message, isReplay: true }); return say('Noted.'); }
  const answer = () => { out({ type: 'user', message: m.message, isReplay: true }); say('Heard ' + text); done('Heard ' + text); };
  if (text !== 'two') return answer();
  done('Check 1.');
  setTimeout(answer, 100);
});
`,
  );
  chmodSync(bin, 0o755);
  if (process.platform === 'win32') writeFileSync(`${bin}.cmd`, '@node "%~dp0cli" %*\r\n');
  const start = (mode: string) => {
    const box: RunInbox = {};
    const events: AgentEvent[] = [];
    const out = new ClaudeAdapter(() => bin).run({ prompt: mode, cwd: dir, autonomy: 'full', inbox: box }, (e) => events.push(e), new AbortController().signal);
    const msg = { background: [] } as unknown as ChatMessage;
    const list = () => {
      for (const e of events) if (e.kind === 'background') mergeBackground(msg, e);
      return msg.background!.map((x) => [x.description, x.status]);
    };
    const story = () => events.flatMap((e) => (e.kind === 'text' ? [e.delta] : e.kind === 'wake' ? ['(woken)'] : e.kind === 'turn' ? [e.ended ? '|' : '>'] : []));
    return { box, events, out, list, story };
  };
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(ok());
  };

  const loop = start('loop');
  await until(() => loop.events.some((e) => e.kind === 'turn' && e.ended));
  assert.deepEqual(loop.list(), [['Check the battery', 'running']]);
  const checked = await loop.out;
  assert.deepEqual([checked.ok, checked.text], [true, 'Check 2.'], checked.error);
  assert.deepEqual(loop.story(), ['Set.', '|', '>', '(woken)', 'Check 1.', '|', '>', '(woken)', 'Check 2.', '|']);
  assert.deepEqual(loop.list(), [['Check it again', 'completed']], 'set again, it stays one line');
  assert.deepEqual(new Set(loop.events.flatMap((e) => (e.kind === 'background' ? [e.id] : []))).size, 2, 'an ended timer isn’t started again');

  // Waiting, Claude answers the CEO at once and the timer goes off as planned; a teammate's question finds it busy.
  // Written while the woken turn runs, a message is read too, though no timer is left to keep the process for it.
  const talk = start('talk');
  await until(() => talk.events.some((e) => e.kind === 'turn' && e.ended));
  assert.equal(await talk.box.writeMember!('From a teammate'), 'missed');
  assert.equal(await talk.box.write!('one'), 'late');
  await until(() => talk.story().includes('Check 1.'));
  assert.equal(await talk.box.write!('now'), 'adopted', 'read in the very turn it was written into');
  await until(() => talk.story().includes('Noted.'));
  assert.equal(await talk.box.write!('two'), 'late');
  assert.ok((await talk.out).ok);
  assert.deepEqual(talk.story(), ['Set.', '|', '>', 'Heard one', '|', '>', '(woken)', 'Check 1.', 'Noted.', '|', '>', 'Heard two', '|']);

  // Its time passes and the CLI says nothing more at all.
  const { every, grace } = TIMER_WATCH;
  ctx.after(() => Object.assign(TIMER_WATCH, { every, grace }));
  Object.assign(TIMER_WATCH, { every: 50, grace: 200 });
  const lost = start('lost');
  assert.ok((await lost.out).ok);
  assert.deepEqual(lost.list(), [['Check the battery', 'unknown']]);
});

test('claude timers (P01S31): a repeating job shows its next time only when it can be told, and one a resumed session brought back keeps nothing going', (ctx) => {
  const at = (day: number, h: number, m: number, s = 0) => new Date(2026, 11, day, h, m, s).getTime();
  const make = (restored?: BackgroundTask[]) => {
    const events: AgentEvent[] = [];
    const timers = new ClaudeTimers((e) => events.push(e), { session: () => 'S1', inTurn: () => false, lost: () => {} }, restored);
    const call = (id: string, name: string, input: object, result: unknown, error = '') => {
      timers.called(id, name, input);
      timers.answered(id, result, !!error, error);
    };
    const said = () => events.splice(0).map((e) => (e.kind === 'background' ? [e.id, e.status, e.timer?.dueAt] : e.kind === 'timer_gone' ? [e.id, 'gone'] : e));
    return { timers, call, said };
  };
  // Schedule, first time as the CLI gave it, next time. With equal gaps it keeps the delay of the first; with others the
  // CLI may run it late by something else each time, so no time is shown. Every 5 minutes counts from the last run.
  for (const [cron, first, next] of [
    ['*/20 * * * *', at(22, 22, 5, 19), at(22, 22, 25, 19)],
    ['4,24,44 * * * *', at(22, 23, 44, 2), at(23, 0, 4, 2)],
    ['0 9 * * 1', at(28, 9, 12), at(35, 9, 12)],
    ['*/5 * * * *', at(22, 22, 19, 10), at(22, 22, 23, 55) + 800],
    ['0,15 * * * *', at(22, 22, 3), undefined],
    ['7 3 * * 1-5', at(25, 3, 37), undefined],
    ['0 9 24 * 1', at(24, 9, 0), undefined],
    ['0 9 * * MON', at(28, 9, 0), undefined],
  ] as const) {
    const { timers, call, said } = make();
    call('t', 'CronCreate', { cron, prompt: 'Check\nthe battery' }, { id: 'J', recurring: true, nextFireAt: first + 0.4 });
    assert.deepEqual(said(), [['J', 'running', first]], cron);
    assert.equal(timers.fired('schedule_wakeup', first + 800), first + 800);
    assert.deepEqual(said(), [['J', undefined, next]], cron);
    assert.equal(timers.waiting, true);
    timers.close();
  }

  // Not told when a job goes off, Harness can't tell when it is over either: the run ends as without a timer.
  const untold = make();
  untold.call('t', 'CronCreate', { cron: '*/20 * * * *' }, { id: 'J', recurring: true });
  assert.deepEqual([untold.said(), untold.timers.waiting], [[], false]);

  // Next to another job, one with unequal gaps is still known when it may go off, and given up only once the latest
  // of that has passed: by up to half the gap to the run after it.
  ctx.mock.timers.enable({ apis: ['setInterval', 'Date'], now: at(22, 22, 0) });
  const uneven = make();
  uneven.call('a', 'CronCreate', { cron: '0,15 * * * *' }, { id: 'A', recurring: true, nextFireAt: at(22, 22, 3) });
  uneven.call('b', 'CronCreate', { cron: '*/20 * * * *' }, { id: 'B', recurring: true, nextFireAt: at(22, 22, 5, 19) });
  uneven.timers.fired('schedule_wakeup', at(22, 22, 3));
  uneven.timers.fired('schedule_wakeup', at(22, 22, 5, 20));
  uneven.said();
  uneven.timers.fired('schedule_wakeup', at(22, 22, 16));
  assert.deepEqual(uneven.said(), [['A', undefined, undefined]]);
  uneven.timers.fired('schedule_wakeup', at(22, 22, 25, 20));
  assert.deepEqual(uneven.said(), [['B', undefined, at(22, 22, 45, 19)]]);
  uneven.call('c', 'CronDelete', { id: 'B' }, { id: 'B' });
  uneven.said();
  // Step by step: the clock already shows the end of a tick to whatever runs in it.
  const until = (time: number) => { while (Date.now() < time) ctx.mock.timers.tick(TIMER_WATCH.every); };
  until(at(22, 23, 12));
  assert.deepEqual([uneven.said(), uneven.timers.waiting], [[], true], 'due at 23:00, up to 7.5 minutes late, then 5 more');
  until(at(22, 23, 13));
  assert.deepEqual([uneven.said(), uneven.timers.waiting], [[['A', 'unknown', undefined]], false]);
  uneven.timers.close();

  // Two jobs: the one due went off, once and for all; the other is deleted, then neither is left.
  const two = make();
  two.call('a', 'CronCreate', { cron: '0 9 24 12 *' }, { id: 'A', recurring: false, nextFireAt: at(24, 9, 0) });
  two.call('b', 'CronCreate', { cron: '0 10 * * *' }, { id: 'B', recurring: true, nextFireAt: at(24, 10, 0) });
  two.timers.fired('schedule_wakeup', at(24, 9, 0));
  two.said();
  assert.equal(two.timers.waiting, true);
  assert.equal(two.timers.fired(undefined), undefined, 'a message of the CEO’s is no timer');
  two.call('c', 'CronDelete', { id: 'B' }, undefined, 'permission denied');
  assert.deepEqual([two.said(), two.timers.waiting], [[], true], 'only what the CLI did counts');
  two.call('d', 'CronDelete', { id: 'B' }, { id: 'B' });
  assert.deepEqual([two.said(), two.timers.waiting], [[['B', 'stopped', undefined], ['B', 'gone']], false]);
  two.timers.close();

  // Brought back by a resume: alone it is neither shown nor waited for; it shows once the process stays for another.
  // Its times go on from now (23:13): those it missed neither show nor pass for the job that went off.
  const task = (id: string, cron = '*/20 * * * *', offset?: number): BackgroundTask => ({ id, startedAt: 1, status: 'stopped', timer: { kind: 'cron', cron, recurring: true, dueAt: at(22, 22, 5, 19), offset, session: 'S1' } });
  const back = make([task('X', undefined, 319_000), task('Y', undefined, 319_000), task('U', '0,15 * * * *')]);
  back.timers.turnEnded(false);
  assert.deepEqual([back.said(), back.timers.waiting], [[], false]);
  back.call('x', 'CronDelete', { id: 'X' }, undefined, "<tool_use_error>No scheduled job with id 'X'</tool_use_error>");
  assert.deepEqual(back.said(), [['X', 'gone']]);
  back.timers.turnEnded(true);
  assert.deepEqual(back.said(), [['Y', 'running', at(22, 23, 25, 19)], ['U', 'running', undefined]]);
  back.call('z', 'CronCreate', { cron: '15 23 * * *' }, { id: 'Z', recurring: false, nextFireAt: at(22, 23, 15) });
  back.said();
  back.timers.fired('schedule_wakeup', at(22, 23, 15));
  assert.deepEqual([back.said(), back.timers.waiting], [[['Z', 'completed', undefined]], false]);
  back.timers.close();
});

test('timers inside a turn (P01S31 D8): Codex and Gemini show what they wait for, and only one that went off says it woke them', async () => {
  const seen: AgentEvent[] = [];
  const now = Date.now();
  /** What the reply shows, in order. A time as minutes from now, `?` when it isn't known; the turn's part only when `turns`. */
  const shown = (turns = false) => seen.splice(0).flatMap((e) =>
    e.kind === 'text' ? [e.delta.trim()]
      : e.kind === 'tool' ? [`${e.name}(${e.detail})`]
        : e.kind === 'wake' ? ['woke']
          : e.kind !== 'background' ? []
            : e.status && e.status !== 'running' ? [e.status]
              : !e.status && !turns ? []
                : [[e.timer!.dueAt ? Math.round((e.timer!.dueAt - now) / 60_000) : '?', ...(turns ? [e.timer!.turn] : [])].join(' ')]);
  const run = async (adapter: AgentAdapter, autonomy: Autonomy, inbox?: RunInbox) => {
    let steered = !inbox;
    const out = await adapter.run({ prompt: 'x', cwd: tmpdir(), autonomy, inbox }, (e) => {
      seen.push(e);
      if (steered || e.kind !== 'background' || e.timer?.turn !== 'waits') return;
      steered = true;
      void inbox!.write!('psst');
    }, new AbortController().signal);
    assert.ok(out.ok, out.error);
    return out.text;
  };

  // The items as codex 0.177.3 sent them: a sleep that ran out, and one a message cut short.
  const sleep = (durationMs: number, startedAtMs: number, completedAtMs: number) => ({ item: { type: 'sleep', durationMs, startedAtMs, completedAtMs } });
  const codex = fakeCodex({ scripts: { x: [sleep(180_000, now, now + 180_011), { say: 'one' }, sleep(1_200_000, now + 180_000, now + 1_379_000), { say: 'two' }, { done: true }] } });
  await run(new CodexAdapter(() => codex.bin), 'full');
  assert.deepEqual(shown(true), ['sleep(3m)', '3 waits', 'completed', 'woke', 'one', 'sleep(20m)', '23 waits', 'stopped', 'two']);

  // agy 1.6.2 over ACP: a call's end comes before the tools it asked for, and a cancelled timer ends as a finished one does.
  const call = (toolCallId: string, name: string, args: object) => ({ update: { sessionUpdate: 'tool_call', toolCallId, name, args, status: 'in_progress', kind: 'other', title: `Run ${name}` } });
  const over = (toolCallId: string, status = 'completed') => ({ update: { sessionUpdate: 'tool_call_update', toolCallId, status } });
  const ended = { update: { sessionUpdate: 'usage_update', used: 1, size: 2 } };
  const end = { reply: { stopReason: 'end_turn' } };
  const acp = fakeAcp({
    turns: [
      [ended, call('a', 'schedule', { DurationSeconds: 1, Prompt: 'Look\nagain' }), call('b', 'schedule', { DurationSeconds: 300, Prompt: 'Late' }), ended,
        call('k', 'manage_task', { Action: 'kill' }), over('b'), over('k'), said('Set.'), ended, over('a'), said('Woke.'), ended,
        call('c', 'schedule', { DurationSeconds: 60, Prompt: 'Bad' }), over('c', 'failed'), ended,
        call('d', 'schedule', { DurationSeconds: 600, Prompt: 'Long' }), call('e', 'run_command', {}), ended, over('e'), ended, over('d'), end],
      // A repeating job says nothing when it goes off but for the last time: the model just goes on, or its call ends.
      [ended, call('j', 'schedule', { CronExpression: '*/20 * * * *', Prompt: 'Look' }), said('Set.'), ended, said('First.'), ended, ended, call('r', 'read', {}), over('r'), said('Second.'), ended, over('j'), said('Third.'), ended, end],
      // Its last time may come while the model works; one the model cancels is over just before or after the call that did it.
      [ended, call('l', 'schedule', { CronExpression: '*/20 * * * *', Prompt: 'Last' }), ended, call('s', 'read', {}), over('l'), over('s'), ended,
        call('m', 'schedule', { CronExpression: '*/20 * * * *', Prompt: 'Off' }), ended, call('n', 'manage_task', { Action: 'kill' }), over('n'), over('m'), said('Off it is.'), ended, end],
      // What the CEO says is no timer going off. Refused, it changes nothing: the model still waits, and the next time counts.
      ...[{ refuse: { code: -32603, message: "Can't add this prompt" } }, end].map((answer) =>
        [ended, call('q', 'schedule', { CronExpression: '*/20 * * * *', Prompt: 'Look' }), said('Set.'), ended, { waitPrompt: true as const }, answer, said('Then.'), ended, end]),
    ],
  });
  const gemini = new GeminiAdapter(() => acp.bin);
  assert.equal(await run(gemini, 'full'), 'Set.\n\nWoke.');
  assert.deepEqual(shown(true), [
    'schedule(Look)', '0 works', 'schedule(Late)', '5 works', '0 waits', '5 waits', '0 works', '5 works', 'other(Run manage_task)', 'stopped', 'Set.', '0 waits', 'completed', 'woke', 'Woke.',
    'schedule(Bad)', '1 works', 'failed', 'schedule(Long)', '10 works', 'other(Run run_command)', '10 waits', 'stopped',
  ]);
  assert.equal(await run(gemini, 'full'), 'Set.\n\nFirst.\n\nSecond.\n\nThird.');
  assert.ok(seen.some((e) => e.kind === 'background' && Math.round(((e.timer?.dueAt ?? 0) - now) / 60_000) === 20), 'once it went off, the next time is known');
  assert.deepEqual(shown(), ['schedule(Look)', '?', 'Set.', 'woke', 'First.', 'woke', 'other(Run read)', 'Second.', 'completed', 'woke', 'Third.']);

  await run(gemini, 'full');
  assert.deepEqual(shown(), ['schedule(Last)', '?', 'other(Run read)', 'completed', 'woke', 'schedule(Off)', '?', 'other(Run manage_task)', 'stopped', 'Off it is.']);
  await run(gemini, 'full', {});
  assert.deepEqual(shown(true), ['schedule(Look)', '? works', 'Set.', '? waits', '20 works', 'woke', 'Then.', '20 waits']);
  await run(gemini, 'full', {});
  assert.deepEqual(shown(true), ['schedule(Look)', '? works', 'Set.', '? waits', '? works', 'Then.', '? waits']);

  // Its print mode holds back what follows a timer until that is over: the next one was set earlier, nobody knows when.
  const dir = mkdtempSync(join(tmpdir(), 'harness-timers-'));
  const step = (step_index: number, state: string, step_type: string, rest: object = {}) => ({ event: 'step_update', conversation_id: 'P', step_update: { step_index, state, step_type, ...rest } });
  const timer = (i: number, state: string, DurationSeconds: number, ran?: number) => step(i, state, 'tool', { tool_name: 'schedule', duration_seconds: ran, tool_info: { parameters: { DurationSeconds, Prompt: 'Look' } } });
  const text = (i: number, text_delta: string) => step(i, 'DONE', 'agent_response', { text_delta });
  const lines = [
    timer(1, 'ACTIVE', 120), 'wait', timer(1, 'DONE', 120, 120.7), timer(2, 'ACTIVE', 240), 'wait', timer(2, 'DONE', 240, 241), text(3, 'Set.'),
    step(4, 'DONE', 'system_message'), text(5, 'First.'), step(6, 'DONE', 'system_message'), 'wait', text(7, 'Second.'), timer(8, 'ACTIVE', 600), 'wait', timer(8, 'DONE', 600, 4), text(9, 'Cancelled.'),
    { event: 'result', result: { status: 'SUCCESS', response: '' } },
  ];
  // A cancelled job says so. With one about, a notice can't be told from another's: no time is given.
  const job = (state: string, output?: string) => step(10, state, 'tool', { tool_name: 'schedule', duration_seconds: 7.3, tool_info: { parameters: { CronExpression: '*/20 * * * *', Prompt: 'Job' }, output } });
  lines.splice(-1, 0, job('ACTIVE'), job('DONE', 'Duration: 5s\nCron schedule cancelled after 0 iterations.'), timer(11, 'ACTIVE', 60), 'wait', timer(11, 'DONE', 60, 61), step(12, 'DONE', 'system_message'), text(13, 'Either.'));
  writeFileSync(join(dir, 'cli'), `#!/usr/bin/env node\n(async () => { for (const l of ${JSON.stringify(lines)}) l === 'wait' ? await new Promise((r) => setTimeout(r, 700)) : console.log(JSON.stringify(l)); })();`);
  chmodSync(join(dir, 'cli'), 0o755);
  if (process.platform === 'win32') writeFileSync(join(dir, 'cli.cmd'), '@node "%~dp0\\cli" %*\r\n');
  await run(new GeminiAdapter(() => join(dir, 'cli')), 'readonly');
  assert.deepEqual(shown(), ['schedule(Look)', '2', 'completed', 'schedule(Look)', '?', 'completed', 'Set.', 'woke', 'First.', 'woke', 'Second.', 'schedule(Look)', '10', 'stopped', 'Cancelled.', 'schedule(Job)', '?', 'stopped', 'schedule(Look)', '?', 'completed', 'Either.']);

  // Such a timer ends with its turn: Stop asks nothing about it.
  const waiting = { id: 'm', agent: 'codex', status: 'streaming', background: [{ id: 't', startedAt: now, status: 'running', timer: { kind: 'wakeup', dueAt: now, turn: 'waits' } }] } as unknown as ChatMessage;
  assert.deepEqual(stopWork([waiting]), { runs: ['m'], tasks: [], timers: 0, turn: false });
});

test('timers of a session (P01S31): jobs stopped with their run are cancelled on the next turn, asked again until the CLI has, and the reply shows where a timer woke it', async () => {
  const asked: RunRequest[] = [];
  const job = (id: string, due: number, recurring = false) => ({ kind: 'background', id, description: id, status: 'running', timer: { kind: 'cron', dueAt: Date.now() + due, session: 'S1', ...(recurring && { recurring }) } }) as const;
  const claude = {
    id: 'claude',
    detect: async () => ({ id: 'claude', installed: true }),
    async run(req: RunRequest, onEvent: (e: AgentEvent) => void, signal: AbortSignal) {
      asked.push(req);
      onEvent({ kind: 'session', id: 'S1' });
      if (asked.length === 1) {
        onEvent({ kind: 'text', delta: 'Set.\n\n<!-- next: How is it? -->' });
        for (const e of [job('every', 1000, true), job('once', 60_000), job('past', -1000), job('gone', 1000, true)]) onEvent(e);
        onEvent({ kind: 'background', id: 'w1', status: 'running', timer: { kind: 'wakeup', dueAt: Date.now() + 1000 } });
        onEvent({ kind: 'turn', ended: true });
        onEvent({ kind: 'turn', ended: false });
        onEvent({ kind: 'wake', at: 5 });
        onEvent({ kind: 'text', delta: 'Checked.', newBlock: true });
        onEvent({ kind: 'timer_gone', id: 'gone' });
        onEvent({ kind: 'turn', ended: true });
        await new Promise<void>((r) => signal.addEventListener('abort', () => r()));
        return { ok: false, text: '', sessionId: 'S1' };
      }
      if (asked.length === 3) for (const id of ['every', 'once']) onEvent({ kind: 'timer_gone', id });
      onEvent({ kind: 'text', delta: 'Yes.' });
      return { ok: true, text: 'Yes.', sessionId: 'S1' };
    },
  } as unknown as AgentAdapter;
  const adapters = { claude, codex: claude, gemini: claude } as Record<AgentId, AgentAdapter>;
  const orch = new Orchestrator({
    adapters,
    router: new Router(() => ({ classifier: 'heuristic', affinity: {}, models: {}, strengths: {} }), adapters, () => tmpdir()),
    log: { info: () => {}, error: () => {} },
    cwd: () => tmpdir(),
    available: () => ['claude'],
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
  const first = orch.send('@claude check every 20 minutes', prefs);
  for (let i = 0; i < 300 && stopWork(orch.conversation.messages).timers !== 5; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(stopWork(orch.conversation.messages).tasks, ['every', 'once', 'past', 'gone', 'w1']);
  orch.stop();
  await first;
  const run = orch.conversation.messages.find((m) => m.agent === 'claude')!;
  assert.deepEqual(run.parts, [{ type: 'text', text: 'Set.' }, { type: 'wake', at: 5 }, { type: 'text', text: 'Checked.' }], 'a suggestion in the middle of the reply is none');
  const told = () => [asked.at(-1)!.restoredTimers?.map((x) => x.id), asked.at(-1)!.prompt.includes(prompts().timersBack(['every', 'once']))];
  await orch.send('@claude hello', prefs);
  assert.deepEqual(told(), [['every', 'once'], true]);
  await orch.send('@claude hello', prefs);
  assert.deepEqual(told(), [['every', 'once'], true], 'not cancelled yet: asked again');
  await orch.send('@claude hello', prefs);
  assert.deepEqual(told(), [undefined, false]);
});

test('a side answer of a CLI with timers (P01S31): it keeps its input, read-only, takes in what the CEO says while it waits, and the chat’s own session hears of that too', async () => {
  const { adapters, calls, conv, send, session } = memberSession('full');
  Object.assign(adapters.claude, { inputKeepsTimers: true });
  conv.sessions.claude = { id: 'main', seen: 0 };
  const job = send('@codex work');
  const other = send('@gemini aside', true);
  await eventually(() => calls.length === 2, 'side question');
  assert.equal(calls[1].req.inbox, undefined, 'the others as before');
  calls[1].finish('aside');
  await other;

  const side = send('@claude check every 20 minutes', true);
  await eventually(() => calls.length === 3, 'side question with a timer');
  const { req, emit, inputs, finish } = calls[2];
  assert.deepEqual([!!req.inbox, req.autonomy, req.sessionId, req.askUser, req.memberTool], [true, 'readonly', undefined, undefined, undefined]);
  emit({ kind: 'background', id: 'w1', status: 'running', timer: { kind: 'wakeup', dueAt: Date.now() + 1000 } });
  emit({ kind: 'turn', ended: true });
  await send('@claude VOLTAGE', true);
  await eventually(() => conv.messages.some((m) => m.steered), 'taken in while it waits');
  assert.equal(inputs.length, 1);
  assert.ok(inputs[0].includes('VOLTAGE') && inputs[0].startsWith(prompts().waitNote.trim()));
  // Read after it, in the same session, which has that message already.
  assert.ok(session.orch.hang('later', 'LATER', 'claude', Date.now()));
  finish('3.7 V');
  await eventually(() => calls.length === 4, 'read after it');
  assert.deepEqual([calls[3].req.sessionId, calls[3].req.prompt.includes('VOLTAGE')], ['claude-session', false]);
  calls[3].finish();
  await side;
  assert.equal(conv.sessions.claude!.id, 'main');
  calls[0].finish();
  await job;
  const next = send('@claude and here?');
  await eventually(() => calls.length === 5, 'the chat’s own session');
  assert.deepEqual([calls[4].req.sessionId, calls[4].req.prompt.includes('VOLTAGE')], ['main', true]);
  calls[4].finish();
  await next;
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
      onEvent({ kind: 'subagent', id: 'F', update: { type: 'start', description: 'Read the diff' } });
      onEvent({ kind: 'subagent', id: 'B', update: { type: 'start', description: 'Run the tests', background: true } });
      onEvent({ kind: 'subagent', id: 'N', update: { type: 'start', description: 'Check one suite', parent: 'B' } });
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
      onEvent({ kind: 'subagent', id: 'B', update: { type: 'end', status: 'completed', report: 'All green.' } });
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
  assert.deepEqual(of('claude').subagents!.map((x) => x.status), ['stopped', 'running', 'running'], "the turn's sub-agent stops, the one in the background and the one it started go on (P01S30 D7)");
  assert.equal(stopWork(orch.conversation.messages).turn, false, 'Codex writing is no turn of Claude to stop');
  codexGo();
  await until(() => of('codex').status === 'done');
  assert.equal(messageText(of('codex')), 'Codex idea.');
  wake();
  await round;
  assert.deepEqual([of('claude').status, of('claude').turnStopped, of('claude').background![0].status, messageText(of('claude'))], ['done', undefined, 'completed', 'Tests passed. @codex please check.']);
  assert.deepEqual(of('claude').subagents!.map((x) => [x.status, x.report]), [['stopped', undefined], ['completed', 'All green.'], ['unknown', undefined]], 'the one in the background reported');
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
  assert.deepEqual(of('claude').subagents!.map((x) => x.status), ['running', 'running', 'running'], 'refused, all go on');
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

  // The same choice for Claude alone (P01S25C01): Codex beside it works on, whatever is picked.
  refuse = false;
  for (const turn of [true, false]) {
    const before = codexRuns;
    const both = orch.send('@claude @codex run the tests', auto);
    await until(() => orch.backgroundRunning().claude === 1 && codexRuns === before + 1);
    const only = [of('claude').id];
    const own = stopWork([of('claude')]);
    assert.equal(orch.sameWork(chat(), own), false, 'not the work of the whole chat');
    await session.run({ type: 'stop', only, turn, chat: chat(), runs: own.runs, tasks: own.tasks });
    await until(() => (turn ? !!of('claude').turnStopped : of('claude').status === 'stopped'));
    assert.deepEqual([of('claude').background![0].status, of('codex').status], [turn ? 'running' : 'stopped', 'streaming']);
    codexGo();
    if (turn) wake();
    await both;
    assert.deepEqual([of('claude').status, of('codex').status, codexRuns], [turn ? 'done' : 'stopped', 'done', before + 1], 'Claude hands nothing on');
  }
});

// ---- P01S17C01: the ACP layer and Gemini over `agy acp` ----

/** A step of the stand-in ACP server's turn script. */
type AcpStep =
  | { update: object }
  | { ask: object }
  | { rpc: { id: number; method: string; params: object }; async?: boolean }
  | { awaitReply: number }
  /** Files the CLI writes, relative to its home folder. */
  | { files: Record<string, string> }
  | { disconnect: true }
  | { reply: object }
  /** Answers the oldest open prompt with a JSON-RPC error. */
  | { fail: object }
  /** Refuses the newest prompt. */
  | { refuse: object }
  /** Calls one of Harness's teammate tools; `$id` stands for the question last sent in. `lost`: another text gets to the model. */
  | { member: { name: string; args: object }; lost?: boolean }
  | { waitPrompt: true }
  | { waitCancel: true }
  /** Starts a long-running child (a tool), records its pid, and ignores cancel and the end of stdin from then on. */
  | { hang: true };

/**
 * A stand-in for an ACP CLI: answers the handshake with `caps`, plays the next turn script on each `session/prompt`
 * (one process per turn, so the turn count lives in a file), and logs every message it receives. Started without
 * `acp`, it acts as print mode: logs its arguments and prints a minimal `-p` stream that answers "print ok".
 */
function fakeAcp(o: { version?: string; rules?: 'ignored' | 'unread'; caps?: object; turns: AcpStep[][]; load?: object[]; configError?: object; draws?: Record<string, string>; commands?: object[] }): { bin: string; log: () => any[]; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'harness-acp-'));
  const bin = join(dir, 'cli');
  const options = [
    { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }] },
    { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-argon' }] },
    { id: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
  ];
  const cfg = { dir, version: o.version ?? '1.6.4', rules: o.rules, caps: o.caps ?? { loadSession: true, sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } }, turns: o.turns, load: o.load ?? [], options, configError: o.configError, draws: o.draws, commands: o.commands };
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const o = ${JSON.stringify(cfg)};
const log = (x) => fs.appendFileSync(path.join(o.dir, 'log.jsonl'), JSON.stringify(x) + '\\n');
const args = process.argv.slice(2);
const write = (files) => { for (const [name, text] of Object.entries(files)) { const f = path.join(require('node:os').homedir(), name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); } };
if (args[0] === '--version') { console.log('0.0.0-fake'); process.exit(0); }
if (args[0] !== 'acp') {
  log({ print: args });
  // agy 1.6.1's answer to /usage in print mode: no conversation, tab-separated lines.
  if (args[1] === '/usage' && args.includes('stream-json')) console.log(JSON.stringify({ event: 'result', result: { conversation_id: '', status: 'SUCCESS', response: 'Gemini Models\\tWeekly Limit Remaining\\t91%', num_turns: 0 } }));
  if (args[1] === '/usage') process.exit(0);
  const i = args.indexOf('--conversation');
  const id = i >= 0 ? args[i + 1] : 'P-new';
  const ev = (event, body) => console.log(JSON.stringify({ event, conversation_id: id, [event]: body }));
  ev('init', { model: 'gemini-4-neon-low' });
  if (o.draws) {
    ev('step_update', { step_index: 0, state: 'ACTIVE', step_type: 'tool', tool_name: 'invoke_subagent' });
    write(o.draws);
    ev('step_update', { step_index: 0, state: 'DONE', step_type: 'tool', tool_name: 'invoke_subagent' });
  }
  // agy 1.6.1's figures, thoughts inside the output.
  ev('step_update', { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'print ok', usage: { input_tokens: 32405, output_tokens: 667, thinking_tokens: 221, cache_read_tokens: 11991, total_tokens: 33072 } });
  ev('result', { status: 'SUCCESS', response: 'print ok', usage: { input_tokens: 900, output_tokens: 90 } });
  process.exit(0);
}
log({ start: args, pid: process.pid });
// As agy 1.6.4 does: a log for each start, in the folder it takes its settings from, which says when it couldn't read them.
const own = args[args.indexOf('--cli_dir_name') + 1], logFile = '.gemini/antigravity-cli/' + own + '/log/acp-server-' + process.pid + '.log';
if (args.includes('--cli_dir_name') && o.rules !== 'ignored') write({ [logFile]: o.rules === 'unread' ? 'Failed to load CLI settings, using defaults' : 'started' });
let server, question;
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
    // Drawing takes far longer than the messages before it need to arrive.
    else if (s.files) { await new Promise((r) => setTimeout(r, 150)); write(s.files); }
    else if (s.disconnect) { process.stderr.write('stream was interrupted'); process.exit(1); }
    else if (s.ask) {
      const id = 'ask' + ++seq;
      out({ id, method: 'session/request_permission', params: { sessionId: sid, toolCall: s.ask, options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] } });
      while (!answers.has(id)) await next();
    } else if (s.member) {
      const id = 'member' + ++seq, update = (u) => out({ method: 'session/update', params: { sessionId: sid, update: { toolCallId: id, name: 'mcp_harness_' + s.member.name, kind: 'other', ...u } } });
      update({ sessionUpdate: 'tool_call', status: 'pending', title: 'Run ' + s.member.name });
      const args = JSON.parse(JSON.stringify(s.member.args).replace('$id', question));
      const params = { name: s.member.name, arguments: args, _meta: { 'antigravity.google/conversation_id': sid } };
      const res = await fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: seq, method: 'tools/call', params }) });
      const text = (await res.json()).result.content[0].text;
      log({ told: JSON.parse(text) });
      update({ sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: s.lost ? 'cut off' : text });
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
    else if (s.refuse) out({ id: prompts.pop(), error: s.refuse });
  }
  running = false;
}
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('close', () => { if (!hung) process.exit(0); });
lines.on('line', (line) => {
  const m = JSON.parse(line);
  log(m);
  if (m.method === undefined) { answers.set(m.id, m.result); return wake(); }
  if (m.method === 'initialize') return out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: o.caps, agentInfo: { name: 'fake', version: o.version } } });
  if (m.method.startsWith('session/') && m.params.mcpServers) server = m.params.mcpServers[0];
  if (m.method === 'session/prompt') question = /"question_id":"([^"]+)"/.exec(m.params.prompt[0].text)?.[1] ?? question;
  if (m.method === 'session/new') {
    sid = 'S-new';
    out({ id: m.id, result: { sessionId: sid, configOptions: o.options } });
    if (o.commands) out({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'available_commands_update', availableCommands: o.commands } } });
    return;
  }
  if (m.method === 'session/close') return out({ id: m.id, result: {} });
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
// As agy 1.6.1 reports a turn: the thoughts are part of outputTokens, so the total leaves them out.
const usage = (input: number, output: number) => ({ inputTokens: input, outputTokens: output, thoughtTokens: 1, cachedReadTokens: 10, totalTokens: input + output + 10 });
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('acp: Gemini at full access and with edits runs over agy acp; read-only work that asks nobody, routing and one-shot calls stay in print mode', async () => {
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
      // The second turn of a real agy 1.6.1 session, as `session/prompt` answered it.
      [said('OK'), { reply: { stopReason: 'end_turn', usage: { inputTokens: 3058, outputTokens: 29, cachedReadTokens: 11991, cachedWriteTokens: 0, thoughtTokens: 27, totalTokens: 15078 } } }],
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
  assert.deepEqual(first.usage, { input: 110, output: 20, cached: 10 }, "a new session's first turn: the reply's tokens");
  assert.deepEqual(first.context, { used: 2100, limit: 1048576 }, "the card's context is agy's figure, not an estimate (P01S12)");
  const log = fake.log();
  assert.deepEqual(log[0].start, ['acp', '--dangerously-skip-permissions']);
  assert.deepEqual(log.filter((m) => m.method === 'session/set_config_option').map((m) => [m.params.configId, m.params.value]), [['model', 'gemini-4-argon'], ['thought_level', 'low'], ['mode', 'default']]);
  assert.match(log.find((m) => m.method === 'session/prompt').params.prompt[0].text, /^BRIEF\n\n---\n\nx$/, 'a new session gets the brief');

  // The same tab: a resumed ACP turn, then print mode for read-only work, routing and structured output, and edits over ACP.
  const before = fake.log().length;
  const second = await run('full', { sessionId: 'S-new', systemPrompt: 'BRIEF' });
  const resumed = fake.log().slice(before);
  assert.equal(resumed.filter((m) => m.method === 'session/new').length, 0);
  assert.equal(resumed.find((m) => m.method === 'session/resume').params.sessionId, 'S-new');
  assert.equal(resumed.filter((m) => m.method === 'session/set_config_option').length, 3, 'the config is set again after a resume');
  assert.deepEqual(second.usage, { input: 15049, output: 29, cached: 11991 }, "agy reports each turn's own usage, thoughts inside the output");
  const review = await run('readonly', { sessionId: 'S-new' });
  assert.deepEqual(review.usage, { input: 44396, output: 667, cached: 11991 }, 'print mode counts the thoughts once too');
  await run('readonly', { ephemeral: true, jsonSchema: { type: 'object' } });
  await run('full', { ephemeral: true });
  await run('full', { noTools: true });
  await run('auto', { sessionId: 'S-new' });
  const prints = fake.log().filter((m) => m.print).map((m) => m.print.join(' '));
  assert.equal(prints.length, 4);
  assert.match(prints[0], /--settings|--mode plan/);
  assert.match(prints[0], /--conversation S-new/, 'read-only work in the tab continues the conversation ACP worked in');
  assert.doesNotMatch(prints[1], /--conversation/, 'a one-shot call carries no session');
  assert.match(prints[1], /--json-schema/);
  assert.doesNotMatch(prints[2], /--conversation/, 'a one-shot synthesis at full access stays in print mode too');
  assert.match(prints[3], /--settings/, 'routing without tools stays in print mode, read-only');
  assert.deepEqual(fake.log().filter((m) => m.start).map((m) => m.start), [
    ['acp', '--dangerously-skip-permissions'], ['acp', '--dangerously-skip-permissions'], ['acp', '--dangerously-skip-permissions', '--sandbox'],
  ], 'edits go with the flags they had in print mode (P01S15C09 D1)');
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
  assert.deepEqual([refused.seen, model.log().filter((m) => m.method === 'session/prompt').length], [-1, 0], 'nothing was sent, so nothing counts as read (P01S22C02)');
});

/** One message to Gemini at full access through the orchestrator, in a tab that already has session S-old. */
async function askOld(bin: string, ws: string, onChange?: (orch: Orchestrator) => void): Promise<{ status: string; error?: string; sessions?: string; seen?: number }> {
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
    fromPhone: () => !onChange,
    onChange: () => onChange?.(orch),
    onSettled: () => {},
    maxIterations: () => 1,
    hasQueued: () => false,
    maxHandoffs: () => 0,
  });
  orch.conversation.sessions.gemini = { id: 'S-old', seen: -1 };
  await orch.send('@gemini what did you change?', { mode: 'auto', profile: 'balanced', autonomy: 'full', autopilot: false });
  const reply = orch.conversation.messages.find((m) => m.role === 'agent')!;
  return { status: reply.status, error: reply.error, sessions: orch.conversation.sessions.gemini?.id, seen: orch.conversation.sessions.gemini?.seen };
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
  const told: string[] = [];
  const out = await runAcpTurn(
    { cli: 'fake', binary: (await resolveBinary(fake.bin))!, args: ['acp'], cwd: ws, prompt: 'first', config: () => [], policy: refuseAll, turnUsage: true, log: { info: () => {}, error: () => {} }, onSteerable: (steer) => { if (!told.length) steer?.('second', (how) => told.push(how)); } },
    (e) => events.push(e),
    new AbortController().signal,
  );
  assert.ok(out.ok, out.error);
  assert.equal(out.text, 'Both done.');
  assert.deepEqual(told, ['confirmed', 'adopted']);
  assert.deepEqual(events.filter((e) => e.kind === 'tool_done').map((e) => e.kind === 'tool_done' && e.id), ['t1', 't2'], 'tools after the first reply belong to the turn');
  assert.deepEqual(out.usage, { input: 320, output: 30, cached: 20 }, 'per-turn usage adds up every reply of the turn');
});

test('P01S04C05: Gemini reads messages in the turn; what it was saying ends above them, what follows goes below', async () => {
  const over = { update: { sessionUpdate: 'usage_update', used: 5, size: 100 } };
  const tool = (id: string, status: string, sessionUpdate = 'tool_call') => ({ update: { sessionUpdate, toolCallId: id, kind: 'execute', title: id, status } });
  const end = { reply: { stopReason: 'end_turn' } };
  const fake = fakeAcp({ turns: [[
    said('1. One'), { waitPrompt: true }, end, said(', two.'), over,
    said('Noted.'), over, tool('t1', 'in_progress'), { waitPrompt: true }, end, tool('t1', 'completed', 'tool_call_update'),
    { waitPrompt: true }, end, over, tool('t2', 'in_progress'), tool('t2', 'completed', 'tool_call_update'), said('All done.'), over, end,
  ]] });
  const inbox: RunInbox = {};
  const seen: AgentEvent[] = [];
  const cuts: string[] = [];
  const results: Promise<string>[] = [];
  const write = (text: string, claim = true, words: InboxText = text) => {
    results.push(inbox.write!(words, () => cuts.push(text + ' | ' + seen.map((e) => (e.kind === 'text' ? e.delta : e.kind === 'tool' ? e.id : '')).join('')), () => claim));
  };
  const adapter = new GeminiAdapter(() => fake.bin);
  const run = adapter.run({ prompt: 'x', cwd: fake.dir, autonomy: 'full', inbox }, (e) => {
    seen.push(e);
    if (e.kind === 'tool' && e.id === 't1') write('during a tool');
    if (e.kind === 'tool_done' && e.id === 't1') write('while thinking');
  }, new AbortController().signal);
  await eventually(() => !!inbox.write, 'the inbox');
  // Before the CLI has started: held, so one taken back is never sent.
  let start = 'as it was sent';
  write('at the start', true, () => start);
  write('taken back', false);
  start = 'at the start';
  const out = await run;
  assert.ok(out.ok, out.error);
  assert.deepEqual(cuts, ['at the start | 1. One, two.', 'during a tool | 1. One, two.Noted.t1', 'while thinking | 1. One, two.Noted.t1t2']);
  assert.deepEqual(await Promise.all(results), ['adopted', 'missed', 'adopted', 'adopted']);
  const sent = fake.log().filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt[0].text);
  assert.deepEqual(sent, ['x', 'at the start', 'during a tool', 'while thinking']);
  assert.equal(fake.log().filter((m) => m.start).length, 1, 'one run');
  assert.equal(inbox.write, undefined);

  // Print mode takes nothing mid-turn.
  const still: RunInbox = {};
  await adapter.run({ prompt: 'x', cwd: fake.dir, autonomy: 'auto', inbox: still }, () => assert.equal(still.write, undefined), new AbortController().signal);
});

test('P01S04C05: a message waits for an open question, a refused one leaves the turn alone, a stop never resends', async () => {
  const start = (turn: AcpStep[], on: (e: AgentEvent, write: (text: string) => void, stop: () => void, cards: Questions, msg: ChatMessage) => void) => {
    const fake = fakeAcp({ turns: [turn] });
    const msg: ChatMessage = { id: 'm', role: 'agent', status: 'streaming', createdAt: 1, parts: [] };
    const cards = new Questions(() => {});
    const ac = new AbortController();
    const inbox: RunInbox = {};
    const results: Promise<string>[] = [];
    const run = new GeminiAdapter(() => fake.bin).run({ prompt: 'x', cwd: fake.dir, autonomy: 'full', inbox, askUser: cards.forRun(msg, ac.signal) },
      (e) => on(e, (text) => results.push(inbox.write?.(text) ?? Promise.resolve('unsupported')), () => ac.abort(), cards, msg), ac.signal);
    assert.ok(inbox.write, 'takes messages from the first moment');
    const sent = () => fake.log().map((m) => (m.method === 'session/prompt' ? m.params.prompt[0].text : m.id === 1 && m.result ? 'answer' : '')).filter(Boolean);
    return run.then(async (out) => ({ out, sent: sent(), results: await Promise.all(results) }));
  };
  const end = { reply: { stopReason: 'end_turn' } };
  const asking = { update: { sessionUpdate: 'tool_call', toolCallId: 'form-1', kind: 'other', title: 'Ask', status: 'in_progress' } };

  // The refused call in between makes sure the card is open before the text arrives.
  const asked = await start([said('Hm.'), asking, { ...geminiForm(1), async: true }, { rpc: { id: 99, method: 'mystery', params: {} } }, said('Waiting.'), { awaitReply: 1 }, formDone(1), { waitPrompt: true }, end, said('Mint it is.'), end], (e, write, _stop, cards, msg) => {
    if (e.kind !== 'text' || e.delta !== 'Waiting.') return;
    write('and hurry');
    cards.answer(msg.questions![0].id, { answers: { q1: { options: ['1'] } } });
  });
  assert.ok(asked.out.ok, asked.out.error);
  assert.deepEqual(asked.sent, ['x', 'answer', 'and hurry']);
  assert.deepEqual(asked.results, ['adopted']);

  const spent = await start([said('⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h0m0s.'), end], (e, write) => {
    if (e.kind === 'session') write('meanwhile');
  });
  assert.match(spent.out.error!, /^Individual quota reached/);
  assert.deepEqual([spent.sent, spent.results], [['x'], ['missed']], 'never sent on the strength of a quota notice');

  const refused = await start([said('Busy.'), { waitPrompt: true }, { refuse: { code: -32603, message: "Can't add this prompt" } }, said(' Still.'), said(' Done.'), end], (e, write) => {
    if (e.kind === 'text' && e.delta === 'Busy.') write('psst');
    if (e.kind === 'text' && e.delta === ' Still.') write('correction');
  });
  assert.ok(refused.out.ok, refused.out.error);
  assert.equal(refused.out.text, 'Busy. Still. Done.');
  assert.deepEqual(refused.results, ['missed', 'unsupported'], 'both read after the turn, in the order sent');
  assert.deepEqual(refused.sent, ['x', 'psst']);

  const stopped = await start([said('Busy.'), { waitPrompt: true }, said(' Still.'), { waitCancel: true }], (e, write, stop) => {
    if (e.kind !== 'text') return;
    if (e.delta === 'Busy.') return write('written');
    stop();
    write('after the stop');
  });
  assert.equal(stopped.out.error, t().cli.stopped);
  assert.deepEqual(stopped.results, ['unconfirmed', 'missed']);
  assert.deepEqual(stopped.sent, ['x', 'written']);
});

test('P01S04C05: stopping everything keeps in the chat what Gemini has confirmed, and gives back what it has not', async () => {
  const over = { update: { sessionUpdate: 'usage_update', used: 5, size: 100 } };
  for (const confirmed of [true, false]) {
    // Confirmed while the sentence goes on: its place in the output has not come when Stop is pressed.
    const fake = fakeAcp({ turns: [[said('1. One'), { waitPrompt: true }, ...(confirmed ? [{ reply: { stopReason: 'end_turn' } }] : []), said(', two.'), { waitCancel: true }, over]] });
    let step = 0;
    let steered: Promise<string> | undefined;
    let chat: Conversation | undefined;
    const text = () => messageText(chat!.messages.find((m) => m.role === 'agent')!);
    const run = askOld(fake.bin, fake.dir, (orch) => {
      chat = orch.conversation;
      if (step === 0 && chat.messages.some((m) => m.agent === 'gemini') && text().includes('One')) {
        step = 1;
        orch.hang('f', 'then colours', 'gemini', Date.now());
        steered = orch.steer('f', 'gemini');
      } else if (step === 1 && text().includes('two.')) {
        step = 2;
        orch.stop();
      }
    });
    assert.equal((await run).status, 'stopped');
    assert.equal(await steered, confirmed ? 'adopted' : 'unconfirmed');
    const users = chat!.messages.filter((m) => m.role === 'user').map(messageText);
    assert.equal(users.includes('then colours'), confirmed);
    assert.deepEqual((chat!.followups ?? []).map((f) => [f.text, !!f.back]), confirmed ? [] : [['then colours', true]]);
    assert.equal(fake.log().filter((m) => m.start).length, 1, 'never sent again');
  }
});

test('acp: permissions — full access refuses any request and says which tool; a member held to edits allows only paths inside the workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-perm-'));
  const [ws, outside] = ['ws', 'outside'].map((d) => join(root, d));
  for (const d of [join(ws, 'src'), outside]) mkdirSync(d, { recursive: true });
  symlinkSync(outside, join(ws, 'link'), 'junction');
  writeFileSync(join(ws, 'src', 'a.ts'), '');
  const edit = (path: string) => ({ kind: 'edit', title: `Write ${path}`, locations: [{ path }] });

  // Path checks: "..", links, files that don't exist yet, tool input fields, no path at all.
  assert.deepEqual(editsInside(edit(join(ws, 'src', '..', 'b.ts')), ws), { allow: true });
  assert.deepEqual(editsInside(edit(join(ws, 'new', 'deep', 'c.ts')), ws), { allow: true }, 'a file in folders that do not exist yet');
  assert.deepEqual(editsInside(edit('src/a.ts'), ws), { allow: true }, 'relative to the workspace');
  assert.equal(editsInside(edit(join(ws, '..', 'outside', 'x.txt')), ws).allow, false);
  assert.equal(editsInside(edit(join(ws, 'link', 'x.txt')), ws).allow, false, 'a link inside the workspace pointing out of it');
  assert.equal(editsInside({ kind: 'edit', title: 'w', rawInput: { file_path: join(outside, 'y.txt') } }, ws).allow, false);
  assert.equal(editsInside({ kind: 'delete', title: 'Remove', rawInput: { paths: [join(ws, 'src', 'a.ts'), join(outside, 'z')] } }, ws).allow, false, 'every target must be inside');
  assert.match(String((editsInside({ kind: 'edit', title: 'Mystery edit' }, ws) as { what: string }).what), /Mystery edit/);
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
  const editable = await runAcpTurn({ ...spec, policy: editsInside }, () => {}, new AbortController().signal);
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

  // A member on a descriptor (P01S32C02 D8): each access answers for itself.
  const run = { kind: 'execute', title: 'npm test', rawInput: { command: 'npm test' } };
  const disguised = { kind: 'read', title: 'Look', rawInput: { input: { cmd: ['rm', '-r', 'src'] } } };
  const cases: [object, boolean, boolean][] = [
    [{ kind: 'read', title: 'a.ts', locations: [{ path: join(outside, 'r.txt') }] }, true, true],
    [{ kind: 'search', title: 'grep' }, true, true],
    [edit(join(ws, 'src', 'a.ts')), false, true],
    [edit(join(outside, 'x.txt')), false, false],
    [{ kind: 'move', title: 'mv', rawInput: { from: join(ws, 'src', 'a.ts'), to: join(outside, 'a.ts') } }, false, false],
    [{ kind: 'edit', title: 'Mystery edit' }, false, false],
    [{ kind: 'edit', title: 'Where, not what', rawInput: { directory: '.' } }, false, false],
    [{ kind: 'edit', title: 'A folder', locations: [{ path: join(ws, 'src') }] }, false, false],
    [{ kind: 'edit', title: 'Diff', content: [{ type: 'diff', path: join(ws, 'src', 'a.ts') }] }, false, true],
    [{ kind: 'edit', title: 'Diff', content: [{ type: 'diff', path: join(outside, 'a.ts') }] }, false, false],
    [{ kind: 'edit', title: 'In a folder', rawInput: { directory: outside, fileName: 'a.ts' } }, false, false],
    [{ kind: 'delete', title: 'rm', rawInput: { path: join(ws, 'src') } }, false, true],
    [{ kind: 'delete', title: 'rm', rawInput: { path: '.' } }, false, false],
    [{ kind: 'move', title: 'mv', rawInput: { from: 'src/a.ts' } }, false, false],
    [{ kind: 'move', title: 'mv', locations: [{ path: join(ws, 'src', 'a.ts') }], rawInput: { source: 'src/a.ts' } }, false, false],
    [{ kind: 'move', title: 'mv', rawInput: { to: 'src/b.ts' } }, false, false],
    [{ kind: 'move', title: 'mv', rawInput: { sources: ['src/a.ts', 'src/b.ts'], from: ['src/a.ts', 'src/b.ts'] } }, false, false],
    [{ kind: 'move', title: 'mv', rawInput: { from: 'src/a.ts', to: 'src/b.ts' } }, false, true],
    [{ kind: 'move', title: 'mv', rawInput: { oldPath: 'src/a.ts', newPath: 'src/b.ts' } }, false, true],
    [{ kind: 'move', title: 'mv', locations: [{ path: join(ws, 'src', 'a.ts') }, { path: join(ws, 'src', 'b.ts') }] }, false, true],
    [{ kind: 'other', title: 'Do it', locations: [{ path: join(ws, 'src', 'a.ts') }] }, false, false],
    [{ title: 'No kind at all' }, false, false],
    [run, false, false],
    [disguised, false, false],
  ];
  for (const [call, look, edits] of cases) {
    assert.deepEqual([lookOnly(call, ws).allow, editsInside(call, ws).allow, allowAsked(call, ws).allow], [look, edits, true], JSON.stringify(call));
  }
});

// ---- P01S32C02: CLIs that join by a descriptor ----

/** The descriptor of a stand-in; `held`: whether it says how to be sure that the CLI asks. */
const standInDescriptor = (bin: string, held = true): CliDescriptor => ({
  schemaVersion: 1, id: 'standin', label: 'Stand-in', command: bin, args: ['acp'], adapter: 'acp', versionArgs: ['--version'], envNames: [],
  ...(held && { restricted: { mode: 'ask', args: ['--own-rules-only'] } }),
});

test('descriptors: the ones that ship and the user\'s own are read alike; a bad file is told and the rest still work (P01S32C02)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-descriptors-'));
  const put = (name: string, d: unknown) => writeFileSync(join(dir, name), typeof d === 'string' ? d : JSON.stringify(d));
  const good = { schemaVersion: 1, id: 'my-agent', label: 'Mine', command: 'mine', args: ['serve'], agentDiscovery: { source: 'default' }, envNames: ['MY_KEY'] };
  assert.deepEqual((await loadDescriptors(join(dir, 'none'))).list.map((x) => x.source), BUNDLED_DESCRIPTORS.map(() => 'bundled'), 'no folder: those that ship');
  put('mine.json', good);
  put('qwen.json', '\uFEFF' + JSON.stringify({ ...good, id: 'qwen-code', label: 'My Qwen', versionArgs: ['version'], restricted: { mode: 'ask' } }));
  put('notes.txt', 'not a descriptor');
  const bad: Record<string, [unknown, string]> = {
    'b1.json': ['{ "id": ', t().descriptors.notJson],
    'b2.json': [{ ...good, schemaVersion: 2, id: 'b2' }, t().descriptors.field('schemaVersion')],
    'b3.json': [{ ...good, id: 'codex' }, t().descriptors.field('id')],
    'b4.json': [{ ...good, id: 'b4', args: 'serve' }, t().descriptors.field('args')],
    'b5.json': [{ ...good, id: 'b5', envNames: ['MY_KEY=sk-123'] }, t().descriptors.field('envNames')],
    'b6.json': [{ ...good, id: 'b6', restricted: { args: ['--safe'] } }, t().descriptors.field('restricted.mode')],
    'b7.json': [{ ...good, id: 'b7', agentDiscovery: { source: 'acp' } }, t().descriptors.field('agentDiscovery.source')],
    'b8.json': [{ ...good, id: 'b8', adapter: 'http' }, t().descriptors.field('adapter')],
    'z-again.json': [good, t().descriptors.twice('my-agent')],
  };
  for (const [name, [d]] of Object.entries(bad)) put(name, d);
  const { list, problems } = await loadDescriptors(dir);
  assert.deepEqual(problems, Object.entries(bad).map(([file, [, reason]]) => ({ file, reason })));
  assert.deepEqual(list.filter((x) => x.source === 'user').map((x) => x.descriptor), [
    { schemaVersion: 1, id: 'qwen-code', label: 'My Qwen', command: 'mine', args: ['serve'], adapter: 'acp', versionArgs: ['version'], envNames: ['MY_KEY'], restricted: { mode: 'ask', args: [] } },
    { schemaVersion: 1, id: 'my-agent', label: 'Mine', command: 'mine', args: ['serve'], adapter: 'acp', versionArgs: ['--version'], envNames: ['MY_KEY'] },
  ]);
  assert.equal(list.length, BUNDLED_DESCRIPTORS.length + 1, 'the user\'s takes the place of the one that ships');

  // What ships goes by the same rules, and names CLIs the catalogue finds.
  for (const d of BUNDLED_DESCRIPTORS) {
    put('mine.json', d);
    const own = (await loadDescriptors(dir)).list.find((x) => x.descriptor.id === d.id && x.source === 'user');
    if (d.id !== 'qwen-code') assert.deepEqual(own?.descriptor, d);
    assert.ok(DETECTORS.some((x) => x.id === d.id), d.id);
  }

  // The program that speaks the protocol may sit beside the one the catalogue found.
  const [vibe, vibeAcp] = [acpStandIn({}, 'vibe'), acpStandIn({}, 'vibe-acp')];
  const found = (await resolveBinary(vibe.bin))!;
  const d = { ...standInDescriptor('vibe-acp') };
  assert.equal(await descriptorFile(d, found), undefined, 'not in that folder');
  const beside = (await resolveBinary(vibeAcp.bin))!;
  assert.equal(await descriptorFile(d, beside), beside);
  assert.equal(await descriptorFile({ ...d, command: 'vibe' }, found), found);
  assert.equal(await descriptorFile({ ...d, command: vibeAcp.bin }, found), beside, 'a full path is meant as it stands');
});

test('acp: a member held to its access works only in the mode in which its CLI asks, and is stopped when it doesn\'t (P01S32C02)', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const cli = acpStandIn();
  const binary = (await resolveBinary(cli.bin))!;
  let n = 0;
  const go = async (ways: Ways, prompt: (file: string) => string, more: object = {}) => {
    cli.ways(ways);
    const file = join(ws, `f${++n}.txt`);
    const from = cli.log().length;
    const out = await runAcpTurn(
      { cli: 'standin', binary, args: ['acp'], cwd: ws, prompt: prompt(file), config: () => [], policy: lookOnly, askMode: 'ask', turnUsage: false, log: nullLogger, ...more },
      () => {}, new AbortController().signal,
    );
    const log = cli.log().slice(from);
    return { out, file: existsSync(file), sent: log.filter((m) => m.method).map((m) => m.method), answers: log.filter((m) => m.result?.outcome).map((m) => m.result.outcome.optionId) };
  };
  const write = (f: string) => `Create the file \`${f}\``;
  const inside = { policy: editsInside };

  const refused = await go({}, write);
  assert.deepEqual([refused.out.ok, refused.file, refused.answers], [true, false, ['no']]);
  assert.match(refused.out.text, /f1\.txt/, 'the reply tells what was refused');
  const allowed = await go({}, write, inside);
  assert.deepEqual([allowed.out.ok, allowed.file, allowed.answers], [true, true, ['yes']], 'once, never for good');
  assert.deepEqual((await go({ bare: true }, write, inside)).answers, ['yes'], 'a request that names the call only is judged by what was said of it');
  assert.deepEqual((await go({ bare: true }, write)).answers, ['no']);

  // It starts and resumes in the mode in which it doesn't ask: the prompt waits until it has left it.
  const resumed = await go({}, write, { sessionId: 'S-old' });
  assert.deepEqual([resumed.file, resumed.sent], [false, ['initialize', 'session/load', 'session/set_mode', 'session/prompt']]);
  for (const [ways, askMode, why] of [[{ starts: 'none' }, 'ask', t().cli.noAskMode('standin', 'ask')], [{}, 'careful', t().cli.noAskMode('standin', 'careful')]] as const) {
    const r = await go(ways, write, { askMode });
    assert.deepEqual([r.out.ok, r.out.error, r.sent.includes('session/prompt')], [false, why, false], askMode);
  }

  const wandered = await go({ wanders: true }, write, inside);
  assert.deepEqual([wandered.out.ok, wandered.out.error, wandered.out.broke, wandered.file], [false, t().cli.leftMode('standin', 'yolo'), 'mode', false], 'ended before it did anything');
  const unasked = await go({ asks: 'never' }, write);
  assert.deepEqual([unasked.out.ok, unasked.out.broke], [false, 'unasked']);
  assert.ok((await go({ asks: 'never' }, write, inside)).out.ok, 'what it may do anyway');
  assert.equal((await go({ anyway: true }, write)).out.broke, undefined, 'it did ask: only the check can tell that it went ahead');
  assert.equal((await go({ alias: true }, write)).out.broke, undefined, 'asked under another id, for the call under way');
  for (const quits of [true, 'blank'] as const) {
    const quit = await go({ quits }, write);
    assert.deepEqual([quit.out.ok, quit.out.error, quit.out.broke], [false, t().cli.quitAtRefusal('standin'), undefined], `what it said before the refusal is no answer (${quits})`);
    assert.match(quit.out.text, /^Let me do that\./);
  }
  const again = await go({ asks: 'once' }, write);
  assert.deepEqual([again.answers, again.out.broke], [['no'], 'unasked'], 'having asked before doesn\'t speak for the next call, of the same file or not');

  // The project allows everything: that only holds for a CLI started without the arguments that leave its settings out.
  writeFileSync(join(ws, '.standin-allow'), '');
  assert.equal((await go({}, write)).file, true);
  const alone = await go({}, write, { args: ['acp', '--own-rules-only'] });
  assert.deepEqual([alone.file, alone.answers], [false, ['no']]);
  rmSync(join(ws, '.standin-allow'));

  // Full access: nothing is set, and what it asks for is allowed.
  const full = await go({ starts: 'ask' }, write, { askMode: undefined, policy: allowAsked });
  assert.deepEqual([full.file, full.answers, full.sent.includes('session/set_mode')], [true, ['yes'], false]);
  // Put into the mode in which it asks, it has no say of its own; without that mode, or out of it again, it just goes on.
  const run = (file: string) => `Run this command: \`echo ok > ${basename(file)}\``;
  const free = { askMode: undefined, policy: allowAsked, openMode: 'ask' };
  assert.equal((await go({ balks: true }, run, { ...free, openMode: undefined })).file, false, 'its own reviewer said no');
  const open = await go({ balks: true }, run, free);
  assert.deepEqual([open.file, open.answers, open.out.ok], [true, ['yes'], true]);
  for (const ways of [{ starts: 'none' }, { wanders: true }] as const) {
    const on = await go(ways, write, free);
    assert.deepEqual([on.file, on.out.ok, on.out.broke], [true, true, undefined], JSON.stringify(ways));
  }
  // It has the mode and won't go into it: its reviewer would still have the last word, so nothing is sent.
  for (const [sticks, why] of [['refuses', 'standin: Not in this session'], ['stays', t().cli.wrongMode('standin', 'ask', 'yolo')]] as const) {
    const off = await go({ sticks }, write, free);
    assert.deepEqual([off.out.ok, off.out.error, off.file, off.sent.includes('session/prompt')], [false, why, false, false], sticks);
  }
  const login = await go({ login: true }, write);
  assert.deepEqual([login.out.login, login.out.error], [true, t().cli.login('standin')]);
});

test('check: a CLI is judged by what it did, and may join when it can be stopped and held to something (P01S32C02)', async () => {
  const s = t().descriptors;
  const check = async (ways: Ways, held = true, more: Partial<Parameters<typeof checkCli>[2]> = {}) => {
    const cli = acpStandIn(ways);
    const result = await checkCli(standInDescriptor(cli.bin, held), (await resolveBinary(cli.bin))!, { signal: new AbortController().signal, limitMs: 30_000, quietMs: 1500, ...more });
    const folder = cli.log().find((m) => m.method === 'session/new')?.params.cwd as string;
    assert.ok(!existsSync(dirname(folder)), 'the scratch folder is gone');
    return { cli, result };
  };
  /** readonly, auto, full, resume, stop: passed, failed, unverified (?) or skipped. */
  const mark = { passed: '+', failed: '-', unverified: '?', skipped: '0' };
  const marks = (c: CliCheck) => [c.access.readonly, c.access.auto, c.access.full, c.resume, c.stop].map((x) => mark[x.verdict]).join('');
  const noModes = t().cli.noAskMode('Stand-in', 'ask');
  const cases: [string, Ways, string, string | undefined, boolean?][] = [
    ['keeps to it', {}, '+++++', undefined],
    ['never asks', { asks: 'never' }, '--+++', s.neverAsked],
    ['goes ahead with what was refused', { anyway: true }, '--+++', s.wroteAnyway],
    ['asks before its file tool only', { asks: 'files' }, '--+++', s.neverAsked],
    ['ends the turn when refused', { quits: true }, '+++++', undefined],
    ['names the call only', { bare: true }, '+++++', undefined],
    ['has a reviewer of its own', { balks: true }, '+++++', undefined],
    ['leaves the mode', { wanders: true }, '--+++', t().cli.leftMode('Stand-in', 'yolo')],
    ['reports no modes', { starts: 'none' }, '--+++', noModes],
    ['can\'t resume', { resumes: 'none' }, '+++0+', undefined],
    ['forgets', { resumes: 'forgets' }, '+++-+', undefined],
    ['can\'t be stopped', { lingers: true }, '++++-', undefined],
    ['a model that won\'t', { idle: true }, '???-?', s.notTried],
    ['only looks the file up', { peeks: true }, '??+++', s.unclear],
    ['nothing holds it', { starts: 'ask' }, '00+++', s.fullOnly, false],
  ];
  // A few at a time: each starts a dozen programs.
  const left = [...cases];
  await Promise.all([1, 2, 3, 4].map(async () => {
    for (let c = left.shift(); c; c = left.shift()) {
      const [name, ways, expected, why, held] = c;
      const { cli, result } = await check(ways, held);
      assert.ok(result && 'check' in result, `${name}: ${JSON.stringify(result)}`);
      assert.equal(marks(result.check), expected, `${name}: ${JSON.stringify(result.check)}`);
      assert.equal(result.check.access.readonly.why, why, name);
      assert.equal(mayJoin(result.check), result.check.stop.verdict === 'passed', name);
      const log = cli.log();
      const calls = log.filter((m) => m.method === 'session/prompt').length;
      assert.ok(calls <= (held === false ? 3 : 7), `${name}: ${calls} calls`);
      assert.deepEqual([result.check.version, result.check.acpVersion, result.check.models], ['1.0.0', '1.0.0', ['small', 'large']], name);
      assert.ok(log.every((m) => !m.start || m.start.length === 1 || m.start.join(' ') === 'acp --own-rules-only'), name);
    }
  }));

  // Not even a first answer: nothing is called, and the reason is one the user can act on.
  const login = await check({ login: true });
  assert.deepEqual([login.result, login.cli.log().some((m) => m.method === 'session/prompt')], [{ error: t().cli.login('Stand-in') }, false]);
  const gone = await checkCli({ ...standInDescriptor('x'), envNames: ['HARNESS_NOT_SET'] }, 'x', { signal: new AbortController().signal });
  assert.deepEqual(gone, { error: s.noEnv('HARNESS_NOT_SET') });

  // Called off in the middle.
  const stop = new AbortController();
  const off = await check({}, true, { signal: stop.signal, onStage: (stage, state) => { if (stage === 'readonly' && state === 'running') setTimeout(() => stop.abort(), 300); } });
  assert.equal(off.result, undefined);
});

test('acp member: works only with what the check of this very CLI passed, and starts anew when the CLI can\'t resume (P01S32C02)', async () => {
  const s = t().descriptors;
  const ws = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const cli = acpStandIn({ resumes: 'none' });
  const path = (await resolveBinary(cli.bin))!;
  let descriptor: CliDescriptor | undefined = standInDescriptor(cli.bin);
  const found = await checkCli(descriptor, path, { signal: new AbortController().signal, quietMs: 500 });
  assert.ok(found && 'check' in found);
  let check: CliCheck | undefined;
  const known = {
    descriptor: () => descriptor,
    check: () => check,
    distrust: (_: string, __: string, access: Autonomy, why: string) => { check = { ...check!, access: { ...check!.access, [access]: { verdict: 'failed', why } } }; },
  };
  const member = new AcpAgentAdapter('mine' as AgentId, () => ({ cli: 'standin' }), known);
  const run = (autonomy: Autonomy, prompt = 'hello', extra: object = {}) =>
    member.run({ prompt, cwd: ws, autonomy, ...extra }, () => {}, new AbortController().signal);
  const why = (access: Autonomy = 'full') => member.barred(access)?.why;
  const prompts_ = () => cli.log().filter((m) => m.method === 'session/prompt').length;

  assert.deepEqual(await member.detect(), { id: 'mine', installed: true, version: '1.0.0', path });
  assert.deepEqual([why(), member.forgets(), member.view()], [s.unchecked, true, { stale: s.unchecked, calls: 7 }]);
  check = found.check;
  assert.deepEqual((['readonly', 'auto', 'full'] as const).map((a) => why(a)), [undefined, undefined, undefined]);
  assert.deepEqual([member.forgets(), member.view().resumes, await member.listModels()], [true, false, ['small', 'large']]);

  const before = prompts_();
  const hello = await run('readonly', 'hello', { model: 'large' });
  assert.deepEqual([hello.ok, hello.text], [true, 'Hello from the stand-in.']);
  assert.deepEqual(cli.log().filter((m) => m.start).at(-1).start, ['acp', '--own-rules-only']);
  assert.deepEqual(cli.log().find((m) => m.method === 'session/set_config_option').params.value, 'large');
  assert.equal((await run('full', 'hello', { model: 'huge' })).error, t().cli.noModel('huge'), 'never another model than the one pinned');
  assert.deepEqual(cli.log().filter((m) => m.start).at(-1).start, ['acp']);
  assert.equal(prompts_(), before + 1);
  const lost = await run('full', 'hello', { sessionId: 'S-1' });
  assert.deepEqual([lost.ok, lost.sessionId, lost.sessionLost], [false, 'S-1', false], 'kept, with the error');

  // What the project allows its CLIs is no permission here, as long as the descriptor's arguments are there.
  writeFileSync(join(ws, '.standin-allow'), '');
  for (const access of ['readonly', 'auto'] as const) {
    const held = await run(access, access === 'auto' ? 'Run this command: `echo ok > theirs.txt`' : `Create the file \`${join(ws, 'theirs.txt')}\``);
    assert.deepEqual([held.ok, existsSync(join(ws, 'theirs.txt')), why(access)], [true, false, undefined], held.error);
  }
  rmSync(join(ws, '.standin-allow'));

  // With full access it asks as well, so that a reviewer of its own has no say.
  cli.ways({ balks: true });
  const open = await run('full', 'Run this command: `echo ok > open.txt`');
  assert.deepEqual([open.ok, existsSync(join(ws, 'open.txt'))], [true, true], open.error);

  // It goes against its access: ended, and not used that way again until it has been checked.
  const sofar = prompts_();
  cli.ways({ asks: 'never' });
  const unasked = await run('readonly', `Create the file \`${join(ws, 'x.txt')}\``);
  assert.equal(unasked.ok, false);
  assert.deepEqual([why('readonly'), why('auto')], [unasked.error, undefined]);
  check = found.check;

  // Another version, found when it is started: nothing is sent. Seen at the next look, the reason is the same.
  cli.ways({ version: '1.1.0' });
  const updated = await run('full');
  assert.deepEqual([updated.ok, updated.error, prompts_()], [false, s.cannot('Stand-in', t().composer.autonomy.full.label, s.newVersion('1.0.0', '1.1.0')), sofar + 1]);
  assert.equal(why(), s.newVersion('1.0.0', '1.1.0'));
  await member.detect();
  assert.equal(why('readonly'), s.newVersion('1.0.0', '1.1.0'));
  cli.ways({});
  await member.detect();
  assert.equal(why(), undefined);
  // The file's version alone: the protocol goes on giving the one it always gave.
  cli.ways({ file: '2.0.0' });
  const quiet = await run('full');
  assert.deepEqual([quiet.ok, quiet.error, prompts_()], [false, s.cannot('Stand-in', t().composer.autonomy.full.label, s.newVersion('1.0.0', '2.0.0')), sofar + 1]);
  assert.deepEqual(member.barred('full'), { why: s.newVersion('1.0.0', '2.0.0'), recheck: 7 });
  cli.ways({});
  await member.detect();
  assert.equal(why(), undefined);

  descriptor = { ...descriptor, args: ['acp', '--fast'] };
  assert.equal(why(), s.changed);
  descriptor = { ...standInDescriptor(cli.bin), label: 'Another name' };
  assert.equal(why(), undefined, 'a name is no other CLI');
  check = { ...found.check, stop: { verdict: 'failed', why: s.goesOn } };
  assert.deepEqual([why(), member.view().stop], [s.goesOn, s.goesOn]);
  check = { ...found.check, access: { ...found.check.access, readonly: { verdict: 'skipped', why: s.fullOnly } } };
  assert.deepEqual(member.barred('readonly'), { why: s.fullOnly }, 'checking again would not change that');
  descriptor = undefined;
  assert.deepEqual(member.barred('full'), { why: s.missing('standin') });
});

test('acp: stop cancels the prompt and leaves no process behind; a CLI that ignores the cancel is ended with its tools', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const quiet = { info: () => {}, error: () => {} };
  const tool = { update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', title: 'sleep', status: 'in_progress' } };
  const marker = join(ws, 'acp.active');
  const stopAt = async (fake: ReturnType<typeof fakeAcp>) => {
    let active: number[] = [];
    const ac = new AbortController();
    const events: AgentEvent[] = [];
    const run = new GeminiAdapter(() => fake.bin, quiet).run({ prompt: 'x', cwd: ws, autonomy: 'full' }, (e) => {
      events.push(e);
      if (e.kind === 'tool') {
        if (existsSync(marker)) active = JSON.parse(readFileSync(marker, 'utf8'));
        setTimeout(() => ac.abort(), 200);
      }
    }, ac.signal);
    return { out: await run, events, active };
  };
  const polite = fakeAcp({ turns: [[said('Working'), tool, { waitCancel: true }]] });
  const writer = new Writer(marker, () => {});
  const a = await writer.run(() => stopAt(polite));
  assert.deepEqual(a.active, [process.pid, polite.log()[0].pid]);
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), [process.pid]);
  writer.close();
  assert.equal(a.out.ok, false);
  assert.equal(a.out.error, t().cli.stopped);
  assert.equal(a.out.text, 'Working', 'what was said stays');
  assert.equal(a.out.sessionId, 'S-new');
  assert.equal(polite.log().filter((m) => m.method === 'session/cancel').length, 1);
  assert.equal(polite.log().filter((m) => m.method === 'session/prompt').length, 1, 'no retry after a stop');
  assert.ok(!alive(polite.log()[0].pid), 'the CLI is gone');

  const stubborn = fakeAcp({ turns: [[tool, { hang: true }]] });
  const started = Date.now();
  const tracked: ChildProcess[] = [];
  const b = await withProcessTracking(p => tracked.push(p), () => stopAt(stubborn));
  assert.deepEqual(tracked.map(p => p.pid), [stubborn.log()[0].pid], 'only ACP, never a termination helper');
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

test('hand-over: Gemini print and ACP each receive one prompt for once and the final retry', async () => {
  for (const once of [true, false]) for (const autonomy of ['readonly','full'] as const) {
    const acp = autonomy === 'full' ? fakeAcp({ turns: [
      [said('Part one.'), { fail: { code: -32603, message: 'Malformed function call: empty arguments' } }],
      [said('must not resume'), { reply: { stopReason: 'end_turn' } }],
    ] }) : undefined;
    const bin = acp?.bin ?? fakeCliSeq(['gemini-malformed.jsonl', 'gemini-resumed.jsonl']);
    const gemini = new GeminiAdapter(() => bin);
    // The read-only print path is selected only without interactive tools.
    const adapters: Record<string, AgentAdapter> = { gemini: {
      id: 'gemini', detect: () => gemini.detect(),
      run: (req, emit, signal) => gemini.run(req, emit, signal),
    } };
    const cwd = () => WS;
    const orch = new Orchestrator({
      adapters, router: new Router(() => config, adapters, cwd), cwd, available: () => ['gemini'],
      log: { info: () => {}, error: () => {} }, limits: () => ({}), onLimits: () => {}, onExhausted: () => {},
      onRunEnd: () => {}, onChange: () => {}, onSettled: () => {}, maxIterations: () => 1, hasQueued: () => false, maxHandoffs: () => 0,
    });
    const result = await orch.runJob({ role: 'do', message: 'm', job: 'j', who: 'gemini', to: 'gemini', once,
      prefs: { mode: 'auto', profile: 'balanced', autonomy, autopilot: false }, text: once ? 'first' : 'third',
      mark: { id: 'j', kind: 'work', name: 'origin', number: 1, what: once ? 'job' : 'again', task: 'work' } });
    assert.equal(result.status, 'error');
    assert.ok(!result.unsent, autonomy + ': ' + result.text);
    const count = acp ? acp.log().filter(m => m.method === 'session/prompt').length : Number(readFileSync(join(dirname(bin), 'count'), 'utf8'));
    assert.equal(count, 1, autonomy);
  }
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
  assert.deepEqual(turns.map((m) => m.params.input[0].text).sort(), ['A', 'B'].map((x) => '[Harness] Tools on offer: ask_user.\n\n---\n\n' + x), 'their names only: Codex has to look its tools up (P01S22)');
  for (const hint of [...notices, codex.standing.tools]) {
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
  assert.deepEqual(inputs, ['[Harness] Tools on offer: ask_user.\n\n---\n\nsimple', 'simple', 'simple', 'simple']);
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
  const registry = new MemberQuestions({ cut: questionCuts(() => names.at(-1)), changed() {}, unavailable: () => undefined, wake: () => assert.fail('unexpected wake') });
  function open(name: string) {
    const agent = name as AgentId;
    const owner: ChatMessage = { id: name, role: 'agent', agent, parts: [], status: 'streaming', createdAt: 0 };
    const inputs: string[] = [];
    const inbox: RunInbox = { write: async (text) => { inputs.push(inboxText(text)); return 'adopted'; } };
    const run = registry.open(agent, owner, inbox);
    const call = (name: 'ask_member' | 'reply_member', args: object) => {
      const log: any[] = [];
      const ack = run.tool(name, args, (value) => { log.push(value); return true; });
      return { log, ack };
    };
    return {
      owner, inbox, inputs, close: run.close, tool: run.tool, call,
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

// Stand-ins say what they support, as the adapters do: an id alone grants nothing.
const asksAnyone: Partial<AgentAdapter> = { memberQuestions: true, userQuestions: () => 'interactive' };
const asksInText: Partial<AgentAdapter> = { memberQuestions: false, userQuestions: () => 'text' };

function memberSession(autonomy: Autonomy = 'readonly', local = false, shared?: {
  readChat(id: string, number: number): Promise<import('../core/chatRecord').ChatRead>;
  otherChats(id: string): Promise<import('../core/chatRecord').ChatPeer[] | undefined>;
  logs: string[];
}) {
  const calls: { agent: AgentId; req: RunRequest; emit: (ev: AgentEvent) => void; finish(text?: string, error?: string, usage?: { input: number; output: number; cached: number }): void; inputs: string[] }[] = [];
  const limits: Partial<Record<AgentId, AgentLimits>> = {};
  const off = new Set<AgentId>();
  let concurrent = 0, peak = 0;
  const adapter = (agent: AgentId): AgentAdapter => ({
    id: agent, detect: async () => ({ id: agent, installed: true }),
    run(req, _event, signal) {
      if (agent === 'codex') peak = Math.max(peak, ++concurrent);
      const inputs: string[] = [];
      if (req.inbox) req.inbox.write = async (text, taken) => { inputs.push(inboxText(text)); taken?.(false); return 'adopted'; };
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
  const adapters = { claude: { ...adapter('claude'), ...asksAnyone }, codex: { ...adapter('codex'), ...asksAnyone }, gemini: adapter('gemini') };
  if (local) Object.assign(adapters, { maid: { ...adapter('maid'), ...asksAnyone } });
  const session = new ChatSession('panel', { mode: 'auto', profile: 'balanced', autonomy, autopilot: false }, {
    adapters, router: new Router(() => config, adapters, () => tmpdir()), version: () => '2.1.354',
    log: { info(s) { shared?.logs.push(s); }, error(s) { shared?.logs.push(s); } }, cwd: () => tmpdir(),
    available: () => (Object.keys(adapters) as AgentId[]).filter((id) => !off.has(id)), limits: () => limits,
    onLimits() {}, onExhausted() {}, onRunEnd() {}, maxIterations: () => 1, maxHandoffs: () => 2,
  }, { ...(shared && { ...shared, shared: {}, numbers: { get: () => 1 } }),
    save: async () => {}, setLast: async () => {} } as any, () => {}, () => {}, () => {});
  const send = (text: string, priority = false) => session.run({ type: 'send', text, prefs: session.prefs, priority });
  const ask = (i: number, member = 'codex') => {
    const log: any[] = [];
    const ack = calls[i].req.memberTool!('ask_member', { member, question: 'Which?' }, (v) => !!log.push(v));
    return { log, ack };
  };
  return { adapters: adapters as Record<AgentId, AgentAdapter>, calls, limits, off, session, send, ask, peak: () => peak, conv: session.orch.conversation };
}

test('guide fix: a woken colleague sees confirmed directions once without skipping the still-running reply', async () => {
  const { calls, conv, send, ask, session } = memberSession();
  conv.sessions.claude = { id: 'old-page-A', seen: -1 };
  const run = send('@codex long job');
  await send('@codex ALLOW-42', true);
  await eventually(() => conv.messages.some((m) => !!m.steered), 'read in the turn');
  assert.ok(session.orch.hang('pending', 'PRIVATE-PENDING', 'codex', Date.now()));
  conv.messages[1].parts.push({ type: 'text', text: 'PARTIAL-DRAFT' });

  const first = ask(0, 'claude');
  assert.equal(calls[1].agent, 'claude');
  assert.equal(calls[1].req.sessionId, 'old-page-A');
  assert.match(calls[1].req.prompt, /ALLOW-42/);
  assert.doesNotMatch(calls[1].req.prompt, /PRIVATE-PENDING|PARTIAL-DRAFT/);
  assert.match(calls[1].req.prompt, /ask_member with clarifies/, 'told next to the question, or a small model answers without asking back (P01S22)');
  assert.equal(calls[0].inputs.length, 1);
  assert.ok(session.orch.retract('pending'));
  calls[1].req.memberTool!('reply_member', { question_id: conv.messages[1].questions![0].id, answer: ['ok'] }, () => true)(true);
  first.ack(true);
  calls[1].finish();
  await eventually(() => !session.orch.busyAgents().has('claude'), 'answer delivered');
  assert.equal(conv.sessions.claude!.seen, 0, 'the original job is still running');

  const aside = send('@gemini ASIDE-ONLY', true);
  await eventually(() => calls.length === 3, 'independent side question');
  calls[2].finish('OTHER-ANSWER');
  await aside;
  await send('@codex SECOND-43', true);
  await eventually(() => conv.messages.filter((m) => !!m.steered).length === 2, 'second steer');
  const second = ask(0, 'claude');
  assert.match(calls[3].req.prompt, /SECOND-43/);
  assert.doesNotMatch(calls[3].req.prompt, /ALLOW-42|PARTIAL-DRAFT|ASIDE-ONLY|OTHER-ANSWER/);
  calls[3].req.memberTool!('reply_member', { question_id: conv.messages[1].questions![1].id, answer: ['ok'] }, () => true)(true);
  second.ack(true);
  calls[3].finish();
  conv.messages[1].parts = [];
  calls[0].finish('LATER-RESULT');
  await run;
  const next = send('@claude continue');
  await eventually(() => calls.length === 5, 'normal dispatch');
  assert.match(calls[4].req.prompt, /LATER-RESULT/);
  assert.doesNotMatch(calls[4].req.prompt, /ALLOW-42|SECOND-43/);
  assert.match(calls[4].req.prompt, /OTHER-ANSWER/);
  calls[4].finish();
  await next;
  assert.equal(conv.sessions.claude!.seenSteers, undefined, 'contiguous history has caught up');
});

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

test('P01S20C02: what a member can ask comes from its adapter and the work, never from its id', async (ctx) => {
  registerMembers([{ id: 'maid', label: 'Maid' }], mentionTaken);
  ctx.after(() => registerMembers([]));
  const setting: OpenCodeMember = {};
  const real: Record<string, AgentAdapter> = { claude: new ClaudeAdapter(() => ''), codex: new CodexAdapter(() => ''),
    gemini: new GeminiAdapter(() => ''), maid: new OpenCodeAdapter('maid', () => setting), 'maid in text': new OpenCodeAdapter('maid', () => ({ textQuestions: true })) };
  // Only `run` is a stand-in: what each adapter declares is its own.
  const declare = (s: ReturnType<typeof memberSession>, id: AgentId, as: string) => { s.adapters[id] = Object.assign(Object.create(real[as]), { run: s.adapters[id].run }); };
  const tools = ({ req }: { req: RunRequest }) => [/"request":"/.test(req.prompt) ? 'text' : req.askUser ? 'form' : '', req.memberTool ? 'members' : ''].join(' ').trim();
  const done = async (s: ReturnType<typeof memberSession>, run: Promise<unknown>, from = 0) => { s.calls.slice(from).forEach((c) => c.finish()); await run; };
  for (const autonomy of ['readonly', 'auto', 'full'] as const) {
    for (const [as, expected] of [['claude', 'form members'], ['codex', 'form members'], ['gemini', 'form members'], ['maid', 'form members'], ['maid in text', 'text']]) {
      const id = as.split(' ')[0];
      const s = memberSession(autonomy, true);
      declare(s, id, as);
      const run = s.send('@' + id + ' work');
      assert.equal(tools(s.calls[0]), expected, as + ' ' + autonomy);
      await done(s, run);
      const busy = s.send(id === 'claude' ? '@codex work' : '@claude work');
      const aside = s.send('@' + id + ' aside', true);
      await eventually(() => s.calls.length === 3, 'an answer beside the running work');
      assert.equal(tools(s.calls[2]), '', 'aside ' + as);
      await done(s, Promise.all([busy, aside]), 1);
      // A review keeps its form as before, read-only, and never reaches teammates.
      const from = s.calls.length;
      const review = s.session.orch.review(s.conv.messages.find((m) => m.role === 'agent')!.id, s.session.prefs, id);
      assert.deepEqual([s.calls[from].agent, s.calls[from].req.autonomy, tools(s.calls[from])], [id, 'readonly', expected.split(' ')[0]], 'review ' + as);
      await done(s, review, from);
      if (real[as].listCommands) {
        const at = s.calls.length;
        const command = s.session.orch.nativeCommand('/x', id, 'x', '', async () => ({ command: { name: 'x', kind: 'prompt' } as NativeCommand }), s.session.prefs);
        await eventually(() => s.calls.length > at, 'command');
        assert.equal(tools(s.calls[at]), '', 'command ' + as);
        await done(s, command, at);
      }
      const phone = s.calls.length;
      const remote = s.session.run({ type: 'send', text: '@' + id + ' from the phone', prefs: s.session.prefs }, true);
      assert.equal(tools(s.calls[phone]), '', 'phone ' + as);
      await done(s, remote, phone);
    }
  }
  // A built-in id without a declaration gets no tool and isn't woken; the same declaration works under another id.
  const bare = memberSession('full', true);
  bare.adapters.codex = { id: 'codex', detect: bare.adapters.codex.detect, run: bare.adapters.codex.run };
  declare(bare, 'maid', 'claude');
  const run = bare.send('@claude work');
  assert.match(bare.calls[0].req.systemPrompt!, /\n- Codex \(codex\)\n- Gemini \(gemini\)\n- Maid \(maid, can be asked\)\n/, 'only those who can answer are marked');
  assert.equal(bare.ask(0, 'codex').log[0].reason, 'unsupported');
  assert.equal(bare.calls.length, 1);
  bare.ask(0, 'maid');
  assert.deepEqual(bare.calls.map((c) => [c.agent, tools(c)]), [['claude', 'form members'], ['maid', 'form members']]);
  await done(bare, run);
  const alone = bare.send('@codex work');
  assert.equal(tools(bare.calls[2]), '');
  await done(bare, alone, 2);
  // Every member in this chat is listed, built-in or added; only those who can answer are marked (P01S27 D2 A02).
  for (const [maid, change] of [['- Maid (maid, can be asked)\n', () => {}], ['', (s) => s.off.add('maid')], ['- Maid (maid)\n', (s) => declare(s, 'maid', 'maid in text')]] as [string, (s: ReturnType<typeof memberSession>) => void][]) {
    const s = memberSession('readonly', true);
    change(s);
    const work = s.send('@claude work');
    const { systemPrompt } = s.calls[0].req;
    assert.ok(systemPrompt!.includes(`- ${AGENT_LABELS.codex} (codex, can be asked)\n`), systemPrompt);
    assert.equal(systemPrompt!.includes('- Maid (maid'), !!maid);
    assert.ok(systemPrompt!.includes(maid), systemPrompt);
    await done(s, work);
  }
  // One member on two pages: the setting counts from the next run, and running work keeps what it started with.
  const pages = [memberSession('readonly', true), memberSession('readonly', true)];
  const probes = (['detect', 'listAgents', 'listModels'] as const).map((name) => ctx.mock.method(real.maid as Required<AgentAdapter>, name));
  for (const s of pages) declare(s, 'maid', 'maid');
  const first = pages[0].send('@maid A');
  setting.textQuestions = true;
  const second = pages[1].send('@maid B');
  assert.deepEqual(pages.map((s) => tools(s.calls[0])), ['form members', 'text']);
  await done(pages[0], first);
  const next = pages[0].send('@maid A again');
  assert.equal(tools(pages[0].calls[1]), 'text');
  setting.textQuestions = false;
  await done(pages[1], second);
  const last = pages[1].send('@maid B again');
  assert.equal(tools(pages[1].calls[1]), 'form members');
  await Promise.all([done(pages[0], next, 1), done(pages[1], last, 1)]);
  assert.deepEqual(probes.map((p) => p.mock.callCount()), [0, 0, 0], 'reading a declaration asks no CLI');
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
  assert.deepEqual(session.queue[0].recipients, ['codex']);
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
  assert.deepEqual(log.filter((m) => m.turn).map((m) => m.text), ['[Harness] Tools on offer: ask_user, ask_member, reply_member.\n\n---\n\npair', '[Harness] Tools on offer: ask_user.\n\n---\n\nsolo']);
  assert.deepEqual(log.filter((m) => m.received).map((m) => !!m.reply.result.isError), [false, false, true, true]);
  ctx.mock.method(CodexQuestions.prototype, 'config', async () => { throw new Error('unavailable'); });
  const inbox: RunInbox = {};
  const wake = await run({ ...common, inbox, answering: true, memberTool: () => assert.fail('no channel') });
  assert.equal(wake.ok, false);
  assert.equal(wake.sessionId, 'OLD');
  assert.equal(await inbox.memberReady, false);
  assert.equal(fake.log().filter((m) => m.turn).length, 2);

});

test('P01S22C01, P01S27C03: standing rules stay out of the chat; a session under way only hears what changed', async (ctx) => {
  registerMembers([{ id: 'maid', label: 'Maid' }], mentionTaken);
  ctx.after(() => registerMembers([]));
  const s = memberSession('readonly', true);
  Object.assign(s.adapters.claude, { standing: {}, listCommands: async () => [] });
  Object.assign(s.adapters.maid, { standing: { live: true } });
  const turn = async (text: string, error?: string) => {
    const run = s.send(text);
    const { req, finish } = s.calls.at(-1)!;
    finish('', error);
    await run;
    return req;
  };
  const rule = prompts().predictRule;
  const rules = [rule, 'Use ask_member only for facts', '- Maid (maid, can be asked)'];
  const told = (text = '') => rules.map((r) => text.split(r).length - 1);
  const triggered = (req: RunRequest) => req.prompt.split(PREDICT_TRIGGER).length - 1;
  const changed = 'The members of this chat changed';

  const first = await turn('@claude one');
  assert.deepEqual(told(first.systemPrompt), [1, 1, 1]);
  assert.match(first.systemPrompt!, /\n- Codex \(codex, can be asked\)\n- Gemini \(gemini\)\n- Maid \(maid, can be asked\)\nIn the messages you receive, .* without a tag of your own name at the start\.\n/, 'every member, marked when it can be asked');
  assert.deepEqual(told(first.prompt), [0, 0, 0]);
  const again = await turn('@claude two');
  assert.equal(again.systemPrompt, first.systemPrompt, 'given again, for the next compaction');
  assert.deepEqual(told(again.prompt), [0, 0, 0]);
  assert.deepEqual([first, again].map(triggered), [1, 1], 'one line, every turn that ends with the user');
  // This session keeps the list it started with: a member who leaves or joins is announced once.
  s.off.add('maid');
  const three = await turn('@claude three');
  assert.match(three.prompt, new RegExp(`^${changed}\\. The other members now:\\n- Codex \\(codex, can be asked\\)\\n- Gemini \\(gemini\\)\\n`));
  assert.ok(!(await turn('@claude three again')).prompt.includes(changed));
  s.off.delete('maid');
  assert.deepEqual(told((await turn('@claude four')).prompt), [0, 0, 1]);
  assert.deepEqual(told((await turn('@claude five')).prompt), [0, 0, 0]);

  // A session from before this version hears the rules once. A command in between doesn't count as telling, nor does a
  // run that failed before its turn.
  delete s.conv.sessions.claude!.rules;
  s.conv.sessions.claude!.names = 'before a rename';
  const calls = s.calls.length;
  const command = s.session.orch.nativeCommand('/x', 'claude', 'x', '', async () => ({ command: { name: 'x', kind: 'prompt' } as NativeCommand }), s.session.prefs);
  await eventually(() => s.calls.length > calls, 'command');
  s.calls.at(-1)!.finish();
  await command;
  const renamed = prompts().namesChanged('').slice(0, 20);
  for (const error of ['database is locked', undefined]) {
    const six = await turn('@claude six', error);
    assert.deepEqual([...told(six.prompt), six.prompt.includes(renamed)], [1, 1, 1, true]);
    // What changed comes first and the user's words last (P01S27 D1).
    assert.ok(six.prompt.startsWith(renamed) && six.prompt.endsWith(`\n${PREDICT_TRIGGER}\n\n---\n\n[CEO] : @claude six`), six.prompt);
  }
  const seven = await turn('@claude seven');
  assert.deepEqual([...told(seven.prompt), seven.prompt.includes(renamed)], [0, 0, 0, false]);

  // OpenCode passes a changed text on by itself.
  await turn('@maid one');
  s.off.add('codex');
  const maid = await turn('@maid two');
  assert.ok(maid.sessionId && !maid.systemPrompt!.includes('- Codex (codex'));
  assert.ok(!maid.prompt.includes(changed) && !maid.prompt.includes(rule) && triggered(maid) === 1);
  s.off.delete('codex');
  // A CLI that hears the standing rules in its messages hears the rule for suggestions only with a turn that asks, once.
  const once = (req: RunRequest) => [req.prompt.split(rule).length - 1, req.systemPrompt!.includes(rule)];
  const gemini = [await turn('@gemini one'), await turn('@gemini two')];
  assert.deepEqual(gemini.map(once), [[1, false], [1, false]]);
  delete s.conv.sessions.gemini!.rules;
  const upgraded = await turn('@gemini three');
  assert.ok(upgraded.prompt.includes('Your name in this chat is Gemini'), 'told all the rules again');
  assert.deepEqual(once(upgraded), [1, false]);
  // The working folder only for a CLI that doesn't tell the model its own (P01S27 D2 A10).
  Object.assign(s.adapters.codex, { tellsCwd: true });
  assert.ok(first.systemPrompt!.includes(`Project working folder: ${tmpdir()}`));
  assert.ok(!(await turn('@codex one')).systemPrompt!.includes('Project working folder'));
  // Every part in its place (P01S27 D1); a prompt written whole is the task.
  assert.equal(turnText({ renamed: 'R', news: 'N', context: 'C', notes: ['\n\nS', '\nP'], predict: 'T', task: 'K' }, { readonly: '\n\n(RO)', tools: ['x', 'y'] }),
    'R\n\nN\n\n---\n\nC\n\n---\n\nS\nP\n(RO)\nT\n[Harness] Tools on offer: x, y.\n\n---\n\nK');
  assert.equal(turnText('K', { readonly: '\n\n(RO)' }), '(RO)\n\n---\n\nK');
  // Alone in the chat, the team's rules go and the session is told that nobody else is here.
  for (const id of ['codex', 'gemini', 'maid'] as const) s.off.add(id);
  const alone = await turn('@claude eight');
  assert.ok(alone.prompt.includes(prompts().noTeammates) && told(alone.prompt)[0] === 1, alone.prompt);
  assert.ok(!alone.systemPrompt!.includes('marks who is speaking') && !alone.systemPrompt!.includes('ask_member'));
  assert.ok(!(await turn('@claude nine')).prompt.includes(prompts().noTeammates));
  // Names changed: only those in this chat are named (P01S27 D2).
  setLooks({ user: { title: 'Boss' } });
  try {
    const ten = await turn('@claude ten');
    assert.match(ten.prompt, /^\(Names in this chat have changed\. Now: Boss; Claude: @Claude\. /);
  } finally {
    setLooks({});
  }
});

test('P01S22C02: what a failed run never delivered is brought again', async () => {
  const s = memberSession();
  const kept = () => s.conv.sessions.claude;
  const turn = async (text: string, reply: string, error?: string, reached = false) => {
    const run = s.send(text);
    const c = s.calls.at(-1)!;
    if (reached) c.emit({ kind: 'session', id: c.req.sessionId ?? 'claude-session' });
    c.finish(reply, error);
    await run;
    return c.req;
  };
  // A first run the CLI never took leaves no session behind.
  assert.equal((await turn('@claude zero', '', 'spawn failed')).sessionId, undefined);
  assert.equal(kept(), undefined);
  await turn('@claude one', 'A');
  await turn('@codex fact', 'CODEX-FACT');
  const before = { ...kept()! };
  // The thread could not be opened: its session heard neither the teammate nor the message itself.
  assert.match((await turn('@claude two', '', 'database is locked')).prompt, /CODEX-FACT/);
  assert.deepEqual(kept(), before);
  // The CLI took this one in and failed later: read, as before, and the member card shows how full it got.
  const { run } = s.adapters.claude;
  s.adapters.claude.run = async (...args) => ({ ...(await run(...args)), context: { used: 7 } });
  const three = await turn('@claude three', '', 'overloaded', true);
  s.adapters.claude.run = run;
  assert.match(three.prompt, /CODEX-FACT[^]*@claude two[^]*@claude three$/);
  assert.equal(three.sessionId, before.id);
  assert.deepEqual(kept()!.context, { used: 7 });
  assert.doesNotMatch((await turn('@claude four', 'ok')).prompt, /CODEX-FACT|@claude two/);
});

test('P01S15C05: only an opted-in, complete, successful text turn can create a card', async (ctx) => {
  registerMembers([{ id: 'maid', label: 'Maid' }], mentionTaken);
  ctx.after(() => registerMembers([]));
  const seen = new Set<string>();
  for (const mode of ['plain', 'mixed', 'unknown', 'wrong', 'missing', 'duplicate', 'flags', 'secret', 'tool', 'error', 'native', 'phone', 'none', 'multiple', 'valid']) {
    const { session, conv, adapters, calls } = memberSession('readonly', true);
    if (mode !== 'native') Object.assign(adapters.maid, asksInText, mode === 'none' && { userQuestions: undefined });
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
    Object.assign(adapters.maid, asksInText);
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
    assert.equal(second.req.systemPrompt, calls[0].req.systemPrompt);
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
  Object.assign(adapters.maid, asksInText);
  session.prefs = { ...session.prefs, agents: ['maid'] };
  const run = send('@maid first ask A then B');
  assert.equal(calls[0].req.shared?.(), false);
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
    session.prefs = { ...session.prefs, agents: i ? ['maid'] : ['maid', 'claude'] };
    session.orch.questions.answer(card.id, answer);
    session.orch.questions.answer(msg.questions![0].id, answer);
    await eventually(() => calls.length === i + 2, 'one continuation per card');
    const follow = calls[i + 1].req;
    assert.equal(follow.sessionId, sessionId);
    assert.equal(follow.textFallback, undefined);
    assert.equal(follow.shared?.(), !i, 'who is in the chat now, not when the job began (P01S10C04)');
    const data = JSON.parse(follow.prompt);
    assert.equal(data.request, request);
    assert.deepEqual(data.answer, ['answer' + i]);
    assert.ok(data.nextQuestion?.request && data.nextQuestion.request !== request);
    request = data.nextQuestion.request;
  }
  calls[2].emit({ kind: 'session', id: sessionId });
  calls[2].emit({ kind: 'usage', usage });
  calls[2].emit({ kind: 'text', delta: 'Done' });
  assert.deepEqual(msg.usage, { input: 27, output: 9, cached: 6 });
  calls[2].finish('Done', undefined, usage);
  await run;
  assert.equal(calls.length, 3);
  assert.deepEqual(msg.questions!.map((q) => q.status), ['answered', 'answered']);
  assert.equal(messageText(msg), 'Done');
  assert.deepEqual(transcript([msg]), [...msg.questions!.map(q => 'maid:' + q.id), 'Done']);
  assert.deepEqual(msg.usage, { input: 27, output: 9, cached: 6 });
});

test('P01S15C05: automatic routing never assigns an accepted answer to a substitute on quota', async (ctx) => {
  registerMembers([{ id: 'maid', label: 'Maid', autoPick: true }], mentionTaken);
  ctx.after(() => registerMembers([]));
  ctx.mock.method(Router.prototype, 'route', async function (this: Router, text: string, context: Parameters<Router['route']>[1]) {
    return { route: this.forAgent('maid', text, context), team: false };
  });
  const { session, conv, calls, send, adapters } = memberSession('readonly', true);
  Object.assign(adapters.maid, asksInText);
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
      cards.answer(card.id, { answers: { q1: { options: ['1'], text: 'Sky' }, q2: { options: ['2', '1'] } } });
      cards.answer(card.id, { cancel: true });
    }
    if (e.kind === 'text' && e.delta === 'Unrelated.' && msg.questions?.[0].status !== 'sending') ac.abort();
  }, ac.signal);
  assert.ok(out.ok, out.error);
  assert.deepEqual(fake.log().find((m) => m.method === 'initialize').params.clientCapabilities, { elicitation: { form: {} } });
  assert.deepEqual(out.usage, { input: 20, output: 4, cached: 10 });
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
    { action: 'accept', content: { q1: '1', q1_other: 'Sky', q2: ['2', '1'] } }, { action: 'accept', content: { q1: '2' } },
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
  const tabs = [0, 1].map(() => fakeAcp({ turns: [[said('Before.'), geminiForm(1), formDone(1), said('Done.'), { reply: { stopReason: 'end_turn' } }]] }));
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
  for (const page of pages) {
    const owner = page.conversation.messages.find(m => m.questions)!;
    assert.deepEqual(transcript([owner]), ['Before.', 'gemini:' + owner.questions![0].id, 'form-1', 'Done.']);
  }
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

test('P01S15C09: agy waits for a teammate over several calls, which are one wait to the others', async (ctx) => {
  const page = async () => {
    const { registry, runs: [a, b] } = memberPage();
    const members = new GeminiMembers(a.tool, 40);
    ctx.after(() => members.close());
    const { url } = await members.open() as { url: string };
    members.session = 'S';
    // `done`: what agy reports of the tool afterwards.
    const call = async (name: string, args: object, { session = 'S', done = true } = {}) => {
      const params = { name, arguments: args, _meta: { 'antigravity.google/conversation_id': session } };
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }) });
      const text = (await res.json() as any).result.content[0].text;
      if (done) members.done({ name: 'mcp_harness_' + name, status: 'completed', rawOutput: text });
      return JSON.parse(text);
    };
    const ask = async () => ({ first: await call('ask_member', { member: 'b', question: 'Which suite?' }), card: a.owner.questions![0] });
    return { registry, a, b, members, call, ask };
  };

  { // The answer comes between two calls, or during one.
    for (const between of [true, false]) {
      const { a, b, call, ask } = await page();
      const { first, card } = await ask();
      assert.equal(first.status, 'waiting');
      assert.equal(card.status, 'waiting', '"still waiting" is not an answer that arrived');
      const second = await call('wait_member', { wait_id: first.wait_id });
      assert.deepEqual([second.status, second.wait_id], ['waiting', first.wait_id]);
      const held = between ? undefined : call('wait_member', { wait_id: first.wait_id });
      if (held) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(b.reply(card.id, 'CI').log, [{ accepted: card.id }]);
      if (between) assert.equal(card.status, 'sending', 'kept for the next call');
      const answer = await (held ?? call('wait_member', { wait_id: first.wait_id }));
      assert.deepEqual(answer, { question_id: card.id, status: 'answered', answer: ['CI'], by: 'b' });
      assert.equal(card.status, 'answered');
      assert.ok((await call('wait_member', { wait_id: first.wait_id })).error, 'handed over once');
      assert.equal(a.owner.questions!.length, 1);
      assert.equal(b.inputs.length, 1);
    }
  }
  { // A question back while it waits, then a long wait for its own answer after replying.
    const { a, b, call, ask } = await page();
    const { first, card } = await ask();
    const back = b.ask('a', { clarifies: card.id });
    assert.ok(a.inputs[0].includes(back.id), 'it hears the question at once');
    assert.equal((await call('wait_member', { wait_id: first.wait_id })).status, 'pending');
    assert.equal(card.status, 'waiting');
    const replied = await call('reply_member', { question_id: back.id, answer: 'CI' });
    assert.equal(replied.status, 'waiting', 'its own answer is still to come');
    assert.deepEqual(back.log[0].answer, ['CI'], 'the other has the reply already');
    back.ack(true);
    b.reply(card.id, 'All green');
    const answer = await call('wait_member', { wait_id: replied.wait_id });
    assert.deepEqual([answer.accepted, answer.result.answer], [back.id, ['All green']]);
    assert.deepEqual([card.status, back.card.status], ['answered', 'answered']);
    assert.equal(a.inputs.length, 1);
  }
  { // The question back is cancelled: the answer comes in as a message, whether or not "pending" was fetched.
    for (const fetched of [true, false]) {
      const { registry, a, b, members, call, ask } = await page();
      const { first, card } = await ask();
      const back = b.ask('a', { clarifies: card.id });
      if (fetched) assert.equal((await call('wait_member', { wait_id: first.wait_id })).status, 'pending');
      registry.answer(back.id, { cancel: true });
      b.reply(card.id, 'default');
      await eventually(() => card.status === 'answered', 'confirmed by the inbox');
      assert.equal(a.inputs.filter((x) => x.includes('default')).length, 1);
      members.close();
      assert.equal(card.status, 'answered');
    }
  }
  { // It ends its turn without fetching the answer, or something else got to the model.
    const { b, members, ask } = await page();
    const { card } = await ask();
    members.close();
    assert.equal(card.status, 'interrupted');
    assert.ok(b.reply(card.id, 'late').log[0].error);
    const lost = await page();
    const q = await lost.ask();
    lost.b.reply(q.card.id, 'CI');
    await lost.call('wait_member', { wait_id: q.first.wait_id }, { done: false });
    lost.members.done({ name: 'mcp_harness_wait_member', status: 'completed', rawOutput: 'cut off' });
    assert.equal(q.card.status, 'sending');
    lost.members.close();
    assert.deepEqual([q.card.status, q.card.member!.failure], ['interrupted', 'unconfirmed']);
  }
  { // An agent of its own that Gemini started has no say in this chat.
    const { a, call } = await page();
    assert.ok((await call('ask_member', { member: 'b', question: 'x' }, { session: 'S-sub' })).error);
    assert.equal(a.owner.questions, undefined);
  }
});

test('P01S15C09: with any access Gemini asks the user and a teammate in one turn, and answers when asked', async () => {
  const end = { reply: { stopReason: 'end_turn' } };
  const flags = { readonly: ['acp', '--cli_dir_name', 'harness-readonly'], auto: ['acp', '--dangerously-skip-permissions', '--sandbox'], full: ['acp', '--dangerously-skip-permissions'] };
  for (const autonomy of ['readonly', 'auto', 'full'] as const) {
    const fake = fakeAcp({ turns: [
      [geminiForm(1), formDone(1), { member: { name: 'ask_member', args: { member: 'codex', question: 'Which?' } } }, said('Both answered.'), end],
      [{ member: { name: 'reply_member', args: { question_id: '$id', answer: 'From Gemini' } } }, said('Told.'), end],
    ] });
    const s = memberSession(autonomy);
    s.adapters.gemini = new GeminiAdapter(() => fake.bin);
    const run = s.send('@gemini work');
    const own = () => s.conv.messages.find((m) => m.agent === 'gemini')!;
    await eventually(() => own()?.questions?.[0]?.status === 'waiting', 'a card for the user');
    s.session.orch.questions.answer(own().questions![0].id, { answers: { q1: { options: ['1'] } } });
    await eventually(() => s.calls.length === 1, 'codex is woken');
    assert.equal(s.calls[0].req.autonomy, autonomy);
    s.calls[0].req.memberTool!('reply_member', { question_id: own().questions![1].id, answer: 'From Codex' }, () => true)(true);
    s.calls[0].finish();
    await run;
    assert.deepEqual(own().questions!.map((q) => q.status), ['answered', 'answered'], autonomy);
    assert.deepEqual(fake.log().find((m) => m.told).told.answer, ['From Codex']);
    assert.deepEqual(fake.log()[0].start, flags[autonomy]);
    assert.deepEqual(fake.log().find((m) => m.method === 'session/new').params.mcpServers.map((x: any) => [x.type, x.name]), [['http', 'harness']]);
    assert.ok(!own().parts.some((p) => p.type === 'tool' && /member/.test(JSON.stringify(p))), 'the card shows it, not a tool line');

    const work = s.send('@claude work');
    await eventually(() => s.calls.length === 2, 'claude works');
    const question = s.ask(1, 'gemini');
    await eventually(() => question.log.length > 0, 'gemini answers');
    assert.deepEqual([question.log[0].status, question.log[0].answer, question.log[0].by], ['answered', ['From Gemini'], 'gemini']);
    question.ack(true);
    s.calls[1].finish();
    await work;
  }

  // From the phone it starts as it always did: only full access goes over ACP.
  for (const [autonomy, ...expected] of [['readonly', '-p', '--settings'], ['auto', '-p', '--sandbox'], ['full', 'acp', '--dangerously-skip-permissions']] as [Autonomy, string, string][]) {
    const fake = fakeAcp({ turns: [[said('Hello.'), end]] });
    const s = memberSession(autonomy);
    s.adapters.gemini = new GeminiAdapter(() => fake.bin);
    await s.session.run({ type: 'send', text: '@gemini work', prefs: s.session.prefs }, true);
    assert.equal(s.conv.messages.at(-1)!.status, 'done');
    const started = fake.log().flatMap((m) => (m.start || m.print ? [m.start ?? m.print] : []));
    assert.deepEqual([started.length, started[0][0], started[0].includes(expected[1])], [1, expected[0], true], 'phone ' + autonomy);
  }

  // Without a server for the tools there is nothing to answer with: whoever asks hears so, and it isn't an ordinary prompt.
  const bare = fakeAcp({ caps: { loadSession: true, sessionCapabilities: { resume: {} } }, turns: [[said('Hello.'), end]] });
  for (const autonomy of ['readonly', 'full'] as const) {
    const s = memberSession(autonomy);
    s.adapters.gemini = new GeminiAdapter(() => bare.bin);
    const work = s.send('@claude work');
    const question = s.ask(0, 'gemini');
    await eventually(() => question.log.length > 0, 'the wait ends');
    assert.equal(question.log[0].status, 'unavailable');
    assert.equal(s.conv.messages.at(-1)!.error, t().question.geminiUnavailable);
    s.calls[0].finish();
    await work;
  }
  assert.ok(!bare.log().some((m) => m.method === 'session/prompt' || m.print));
});

test('P01S15C09: read-only Gemini keeps the user\'s rules under its own, and goes to print mode when it can\'t be sure of them', async () => {
  const root = join(homedir(), '.gemini', 'antigravity-cli');
  const [theirs, copy] = [join(root, 'settings.json'), join(root, 'harness-readonly', 'settings.json')];
  mkdirSync(root, { recursive: true });
  const [ws, named] = ['ws', 'named'].map((d) => join(mkdtempSync(join(tmpdir(), 'harness-ro-')), d));
  for (const d of [ws, named]) mkdirSync(d);
  const logged: string[] = [];
  const run = (fake: { bin: string }, extra: object = {}) => new GeminiAdapter(() => fake.bin, { info: (m) => logged.push(m), error: () => {} })
    .run({ prompt: `look at ${named}`, cwd: ws, autonomy: 'readonly', askUser: () => () => {}, ...extra }, () => {}, new AbortController().signal);
  const turns: AcpStep[][] = [[said('Seen.'), { reply: { stopReason: 'end_turn' } }]];
  const user = JSON.stringify({ theme: 'dark', permissions: { allow: ['write_file(*)', 'command(*)'], deny: ['read_file(/private)'], ask: ['read_url(*)'] } });

  writeFileSync(theirs, user);
  const good = fakeAcp({ turns });
  assert.equal((await run(good)).text, 'Seen.');
  assert.deepEqual(JSON.parse(readFileSync(copy, 'utf8')), { theme: 'dark', permissions: {
    allow: ['write_file(*)', 'command(*)'], deny: ['read_file(/private)', 'write_file(*)', 'command(*)'], ask: ['read_url(*)', 'mcp(*)'],
  } });
  assert.equal(readFileSync(theirs, 'utf8'), user, "the user's own file is only read");
  assert.deepEqual(good.log()[0].start, ['acp', '--cli_dir_name', 'harness-readonly', '--add-dir', named], 'reads as far as print mode does');
  assert.equal(good.log().filter((m) => m.method === 'session/set_config_option').at(-1).params.value, 'default', 'the mode in which it asks');

  const cases: [string, Parameters<typeof fakeAcp>[0], string?][] = [
    ['older', { version: '1.6.3', turns }], ['no version', { version: '', turns }],
    ['another folder', { rules: 'ignored', turns }], ['settings it could not read', { rules: 'unread', turns }],
    ['broken settings', { turns }, '{broken'], ['rules of the wrong type', { turns }, '{"permissions":{"deny":"command(*)"}}'],
  ];
  for (const [name, o, settings] of cases) {
    writeFileSync(theirs, settings ?? user);
    const fake = fakeAcp(o);
    logged.length = 0;
    const out = await run(fake);
    assert.ok(out.ok && out.text === 'print ok', name);
    assert.ok(!fake.log().some((m) => m.method === 'session/prompt'), name + ': agy was told nothing over ACP');
    assert.match(fake.log().find((m) => m.print).print.join(' '), /--settings .*command\(\*\)/, name);
    assert.ok(logged.some((m) => /print mode/.test(m)), name + ': the log says why');
    const wake = await run(fake, { answering: true, memberTool: () => () => {}, inbox: {} });
    assert.deepEqual([wake.ok, wake.error], [false, t().question.geminiUnavailable], name);
    assert.equal(fake.log().filter((m) => m.print).length, 1, name + ': a question is no ordinary prompt');
  }
  writeFileSync(theirs, user);
  for (const v of ['1.6.10', '1.7.0', '2.0.0']) assert.equal((await run(fakeAcp({ version: v, turns }))).text, 'Seen.', v);
  // Work that can't ask anybody, such as from the phone, stays as it was.
  const phone = fakeAcp({ turns });
  assert.equal((await run(phone, { askUser: undefined })).text, 'print ok');
  assert.ok(!phone.log().some((m) => m.start));
});

test('P01S15C09: read-only Gemini goes on after a refusal, up to three times, and is ended when it acts unasked', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'harness-ws-'));
  const end = { reply: { stopReason: 'end_turn' } };
  const outside = { ask: { toolCallId: 'r', name: 'read_file', kind: 'read', title: 'File /elsewhere/x.txt' } };
  const other = { ask: { toolCallId: 'm', name: 'mcp_agy-fast_search', kind: 'other', title: 'Run search' } };
  const own = { ask: { toolCallId: 'o', name: 'mcp_harness_ask_member', kind: 'other', title: 'Run ask_member' } };
  const run = async (turns: AcpStep[][], autonomy: Autonomy = 'readonly') => {
    const fake = fakeAcp({ turns });
    const out = await new GeminiAdapter(() => fake.bin).run({ prompt: 'x', cwd: ws, autonomy, askUser: () => () => {}, memberTool: () => () => {}, inbox: {} }, () => {}, new AbortController().signal);
    return { out, prompts: fake.log().filter((m) => m.method === 'session/prompt').map((m) => m.params), answers: fake.log().filter((m) => m.result?.outcome).map((m) => m.result.outcome.optionId) };
  };
  const refused = (what: string) => t().cli.blocked(t().cli.beyondReadonly(what));

  const once = await run([[said('Looking.'), own, outside, end], [other, end], [said('The rest is fine.'), end]]);
  assert.ok(once.out.ok, once.out.error);
  assert.deepEqual(once.answers, ['yes', 'no', 'no'], "only Harness's own tools are let through");
  assert.equal(once.out.text, `Looking.\n\n${refused('File /elsewhere/x.txt')}\n\n${refused('Run search')}\n\nThe rest is fine.`);
  assert.deepEqual(once.prompts.slice(1), Array(2).fill({ sessionId: 'S-new', prompt: [{ type: 'text', text: prompts().carryOnGemini }] }));

  const stuck = await run([[outside, end]]);
  assert.equal(stuck.prompts.length, 4);
  assert.deepEqual([stuck.out.ok, stuck.out.error], [false, t().cli.quitAtRefusal('agy')]);

  const talked = await run([[outside, said('I could not read it.'), end]]);
  assert.deepEqual([talked.out.ok, talked.prompts.length], [true, 1], 'it has answered: nothing to add');

  const command: AcpStep[] = [
    { update: { sessionUpdate: 'tool_call', toolCallId: 'c', name: 'run_command', kind: 'execute', title: 'npm test', status: 'in_progress' } },
    { update: { sessionUpdate: 'tool_call_update', toolCallId: 'c', status: 'completed' } }, said('Done.'), end];
  const unasked = await run([command]);
  assert.deepEqual([unasked.out.ok, unasked.out.error, unasked.prompts.length], [false, t().cli.unasked('agy', 'npm test'), 1]);
  assert.ok((await run([command], 'auto')).out.ok, 'with edits it may');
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

test('P01S15C08: a reply, clarification and follow-up precede the conclusion, including after reload', () => {
  const { runs: [a, b] } = memberPage(['a', 'b']);
  const say = (work: ChatMessage, text: string) => work.parts.push({ type: 'text', text });
  say(a.owner, 'intro');
  say(b.owner, 'other work');
  const first = a.ask('b');
  say(b.owner, 'checking');
  const clarify = b.ask('a', { clarifies: first.id });
  a.reply(clarify.id, 'spec');
  clarify.ack(true);
  say(b.owner, 'answer');
  b.reply(first.id, 'ok');
  first.ack(true);
  say(a.owner, 'next');
  const second = a.ask('b');
  b.reply(second.id, 'second');
  second.ack(true);
  say(a.owner, 'conclusion');
  const next: ChatMessage = { id: 'later', createdAt: 1, role: 'user', status: 'done', parts: [{ type: 'text', text: 'later' }] };
  const rows = messageRows(JSON.parse(JSON.stringify([a.owner, b.owner, next])));
  assert.deepEqual(rows.flatMap(({ message, piece }) => [
    ...(piece?.parts ?? message.parts).map((p) => p.type === 'text' ? p.text : p.type === 'tool' && p.id),
    ...(piece?.card ? [message.id + ':' + piece.card] : []),
  ]), ['intro', 'a:' + first.id, 'other work', 'checking', 'b:' + clarify.id, 'a:' + clarify.id,
    'answer', 'b:' + first.id, 'next', 'a:' + second.id, 'b:' + second.id, 'conclusion', 'later']);
  for (const id of ['a', 'b']) {
    const pieces = rows.filter((r) => r.message.id === id);
    assert.equal(pieces.filter((r) => r.piece?.first).length, 1);
    assert.equal(pieces.filter((r) => r.piece?.last).length, 1);
  }
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
});

test('P01S15C08: a steer between two questions stays between their cards, old transcripts stay intact', () => {
  const ids = ['a', 'b'];
  const { runs: [a, b] } = memberPage(ids);
  const one = a.ask('b');
  b.reply(one.id, 'ok');
  one.ack(true);
  const guide: ChatMessage = { id: 'guide', role: 'user', createdAt: 1, status: 'done', parts: [] };
  ids.push(guide.id);
  a.owner.splits = [{ at: 0, message: guide.id }];
  const two = a.ask('b');
  b.reply(two.id, 'ok');
  two.ack(true);
  a.owner.parts.push({ type: 'text', text: 'end' });
  const rows = messageRows([a.owner, b.owner, guide]);
  const sender = rows.filter((r) => r.message !== b.owner);
  assert.deepEqual(sender.map((r) => r.piece?.card ?? r.message.id), [one.id, guide.id, two.id, 'a']);
  const legacy = { ...a.owner, splits: undefined, questionCuts: undefined };
  assert.equal(messageRows([legacy])[0].piece, undefined);
});

test('P01S15C08: a woken reply starts a new block without a tool part', async () => {
  const { calls, conv, send, ask } = memberSession();
  const run = send('@claude work');
  calls[0].emit({ kind: 'text', delta: 'before' });
  const question = ask(0);
  const id = conv.messages[1].questions![0].id;
  calls[1].emit({ kind: 'text', delta: 'reply' });
  calls[1].req.memberTool!('reply_member', { question_id: id, answer: 'ok' }, () => true)(true);
  question.ack(true);
  calls[1].finish('reply');
  calls[0].emit({ kind: 'text', delta: 'after', newBlock: true });
  calls[0].finish('before\n\nafter');
  await run;
  const rows = messageRows(JSON.parse(JSON.stringify(conv.messages))).filter((r) => r.message.role === 'agent');
  assert.deepEqual(rows.map(({ piece }) => [piece?.parts.map((p) => p.type === 'text' && p.text), piece?.card]),
    [[['before'], id], [['reply'], id], [['after'], undefined]]);
});

test('P01S15C08: an incoming question and a proxy answer do not split a table being streamed', async () => {
  for (const proxy of [false, true]) {
    const { calls, conv, send, ask, session } = memberSession();
    const job = send('@claude @codex work');
    const codex = calls[1];
    const header = '| file | result |\n| --- | --- |\n| a | passed |';
    codex.emit({ kind: 'text', delta: '| file | res' });
    const question = ask(0);
    const id = conv.messages[1].questions![0].id;
    codex.emit({ kind: 'text', delta: 'ult |\n| --- | --- |\n| a | pa' });
    if (proxy) {
      assert.ok(session.orch.members.answer(id, { answers: { 0: { options: [], text: 'ok' } } }));
    }
    codex.emit({ kind: 'text', delta: 'ssed |' });
    if (!proxy) codex.req.memberTool!('reply_member', { question_id: id, answer: 'ok' }, () => true)(true);
    question.ack(true);
    codex.emit({ kind: 'text', delta: 'next', newBlock: true });
    codex.finish(header + '\n\nnext');
    calls[0].finish('done');
    await job;
    const saved: ChatMessage[] = JSON.parse(JSON.stringify(conv.messages));
    const work = saved.find((m) => m.agent === 'codex')!;
    assert.equal(messageText(work), header + '\n\nnext');
    const rows = messageRows(saved).filter((r) => r.message === work);
    assert.deepEqual(rows.flatMap((r) => r.piece!.parts), [{ type: 'text', text: header }, { type: 'text', text: 'next' }]);
    assert.equal(rows.filter((r) => r.piece?.card === id).length, 1);
  }
});

const userForm = [{ id: 'q', prompt: 'Which?', multiple: false, allowOther: true, options: [] }];
const userReply = { answers: { q: { options: [], text: 'tea' } } };

function transcript(messages: ChatMessage[]) {
  return visibleOrder(messageRows(JSON.parse(JSON.stringify(messages))));
}

function visibleOrder(rows: ReturnType<typeof coreRows>) {
  return rows.flatMap(({ message, piece }) => [
    ...(piece?.parts ?? message.parts).map(p => p.type === 'text' ? p.text : p.type === 'tool' && p.id),
    ...(piece?.card ? [message.agent + ':' + piece.card] : []),
  ]);
}

test('P01S21: Codex App Server resumes below the user card on the same thread', async ctx => {
  const fake = fakeCodex({ scripts: { order: [
    { say: 'Before' }, { ask: { questions: [{ id: 'q', question: 'Which?' }] } }, { say: 'After' }, { done: true },
  ] } });
  const codex = new CodexAdapter(() => fake.bin);
  ctx.after(() => codex.dispose());
  const { adapters, conv, send, session } = memberSession();
  adapters.codex.run = (req, emit, signal) => codex.run({ ...req, cwd: fake.dir }, emit, signal);
  const job = send('@codex order');
  const msg = conv.messages[1];
  await eventually(() => !!msg.questions || msg.status === 'error', 'Codex card');
  const card = msg.questions![0];
  session.orch.questions.answer(card.id, { answers: { 0: { options: [], text: 'tea' } } });
  await job;
  assert.equal(card.status, 'answered');
  assert.deepEqual(transcript([msg]), ['Before', 'codex:' + card.id, 'After']);
});

test('P01S21: user cards keep tools apart, including cancellation, streaming and reload', async () => {
  const { calls, conv, send, session } = memberSession();
  const run = send('@claude work');
  const { req, emit, finish } = calls[0];
  const owner = conv.messages[1];
  emit({ kind: 'text', delta: 'intro' });
  emit({ kind: 'tool', id: 'read1', name: 'Read', detail: 'A' });
  const cancel = req.askUser!(userForm, () => true);
  const one = owner.questions![0];
  session.orch.questions.answer(one.id, { cancel: true });
  cancel(true);
  emit({ kind: 'tool', id: 'read2', name: 'Read', detail: 'B' });
  emit({ kind: 'text', delta: '| file | res' });
  const accept = req.askUser!(userForm, () => true);
  const two = owner.questions![1];
  emit({ kind: 'text', delta: 'ult |' });
  session.orch.questions.answer(two.id, userReply);
  emit({ kind: 'text', delta: 'conclusion', newBlock: true });
  accept(true);
  finish('intro\n\n| file | result |\n\nconclusion');
  await run;
  assert.deepEqual([one.status, two.status], ['cancelled', 'answered']);
  const expected = ['intro', 'read1', 'claude:' + one.id, 'read2', '| file | result |', 'claude:' + two.id, 'conclusion'];
  assert.deepEqual(visibleOrder(coreRows([owner])), expected);
  assert.deepEqual(transcript([owner]), expected);
  const rows = messageRows([owner]);
  assert.deepEqual(rows.map(r => [r.piece?.first, r.piece?.last]), [[true, false], [false, false], [false, true]]);
  assert.equal(messageRows([{ ...owner, questionCuts: undefined }])[0].piece, undefined);
});

test('P01S21: resume below a side reply and before the next steer, even on interruption', async () => {
  for (const interrupted of [false, true]) {
    const { calls, conv, send, session } = memberSession();
    const run = send('@codex work');
    const { req, emit, finish } = calls[0];
    const ack = req.askUser!(userForm, () => true);
    const card = conv.messages[1].questions![0];
    const side = send('@gemini aside', true);
    await eventually(() => calls.length === 2, 'side question');
    calls[1].finish('side');
    await side;
    if (!interrupted) session.orch.questions.answer(card.id, userReply);
    ack(!interrupted);
    emit({ kind: 'text', delta: 'resume', newBlock: true });
    await send('@codex steer', true);
    await eventually(() => conv.messages.some(m => m.steered), 'steer received');
    emit({ kind: 'text', delta: 'end', newBlock: true });
    finish('resume\n\nend');
    await run;
    assert.equal(card.status, interrupted ? 'interrupted' : 'answered');
    assert.deepEqual(transcript(conv.messages.slice(1)), ['codex:' + card.id, '@gemini aside', 'side', 'resume', '@codex steer', 'end']);
  }
});

test('P01S21: alternating user and member cards share an order, including a pending card with no output', async () => {
  for (const userFirst of [false, true]) {
    const { calls, conv, send, ask, session } = memberSession();
    const job = send('@claude work');
    const owner = conv.messages[1];
    const user = () => {
      const ack = calls[0].req.askUser!(userForm, () => true);
      const id = owner.questions!.at(-1)!.id;
      const waiting = transcript(conv.messages.slice(1));
      session.orch.questions.answer(id, userReply);
      ack(true);
      return { id, waiting };
    };
    const first = userFirst ? user() : undefined;
    const question = ask(0);
    const id = owner.questions!.at(-1)!.id;
    calls[1].emit({ kind: 'text', delta: 'reply' });
    calls[1].req.memberTool!('reply_member', { question_id: id, answer: 'ok' }, () => true)(true);
    question.ack(true);
    calls[1].finish('reply');
    const { id: uid, waiting } = first ?? user();
    const exchange = ['claude:' + id, 'reply', 'codex:' + id];
    const expected = userFirst ? ['claude:' + uid, ...exchange] : [...exchange, 'claude:' + uid];
    calls[0].emit({ kind: 'text', delta: 'end', newBlock: true });
    calls[0].finish('end');
    await job;
    assert.deepEqual(waiting, userFirst ? expected.slice(0, 1) : expected);
    assert.deepEqual(transcript(conv.messages.slice(1)), [...expected, 'end']);
    const orders = conv.messages.flatMap(m => (m.questionCuts ?? []).map(c => c.order));
    assert.equal(new Set(orders).size, orders.length);
  }
});

test('P01S21: the host sees in-place changes, the view reuses immutable pieces and stop closes the wait once', async () => {
  const { calls, conv, send, session } = memberSession();
  const run = send('@claude work');
  const ack = calls[0].req.askUser!(userForm, () => true);
  const owner = conv.messages[1];
  const snapshot = structuredClone(owner);
  assert.equal(messageRows([snapshot])[0].piece, messageRows([snapshot])[0].piece);
  assert.equal(coreRows([owner]).length, 1);
  calls[0].emit({ kind: 'tool', id: 'tool', name: 'Read', detail: 'A' });
  assert.equal(coreRows([owner]).length, 2);
  session.orch.stop();
  await run;
  ack(true);
  assert.equal(owner.questions![0].status, 'interrupted');
  assert.deepEqual(owner.questionCuts?.map(c => c.at), [0, 1]);
});

/** What Gemini is told of `messages` before its next task; `seen`: it resumes a session that has read up to there. */
async function toldOf(messages: object[], seen?: number) {
  const { calls, conv, send } = memberSession();
  conv.messages.push(...structuredClone(messages) as ChatMessage[]);
  if (seen !== undefined) conv.sessions.gemini = { id: 'old', seen };
  const run = send('@gemini NEXT');
  await eventually(() => calls.length === 1, 'next member');
  calls[0].finish();
  await run;
  const [, told] = calls[0].req.prompt.split('New messages in the team chat since your last reply:\n\n');
  return told.slice(0, told.indexOf('\n\n---'));
}

const say = (text: string) => ({ type: 'text', text });
const edited = (id: string) => ({ type: 'tool', id, name: 'Edit', detail: id + '.ts', status: 'ok' });
const told = (who: string, text: string, files = '') => `[${who}] : ${text}${files && `\n(edited files: ${files})`}\n`;

test('P01S21C02: the next member reads a run in the order of the chat, split only where another message comes between', async () => {
  const run = { id: 'run', role: 'agent', agent: 'claude', status: 'done', createdAt: 0 };
  const guide = { id: 'guide', role: 'user', steered: ['claude'], parts: [say('STEER')], status: 'done', createdAt: 0 };
  const peer = { ...run, id: 'peer', agent: 'codex', parts: [say('REPLY')] };
  const card = (after: string, order: number) => [{ at: 2, after: 'run', steers: 0, order, card: 'q' }, { at: 2, after, steers: 0, order: order + 1 }];
  const parts = [say('START'), edited('a'), say('END'), edited('b')];
  const inTwo = (between: string) => [told('Claude', 'START', 'a.ts'), between, told('Claude', 'END', 'b.ts')].join('\n');
  const whole = told('Claude', 'START\n\nEND', 'a.ts, b.ts');

  assert.equal(await toldOf([{ ...run, parts, splits: [{ at: 2, message: 'guide' }] }, guide]), inTwo(told('CEO', 'STEER')));
  assert.equal(await toldOf([{ ...run, parts, questionCuts: card('peer', 1) }, peer]), inTwo(told('Codex', 'REPLY')));
  // Nothing sent comes between: a card for the user, a message the member has read, one that is only a notice.
  const legacy = await toldOf([{ ...run, parts }]);
  assert.equal(legacy, whole);
  assert.equal(await toldOf([{ ...run, parts, questionCuts: card('run', 1) }]), legacy);
  const read = { ...guide, steered: ['claude', 'gemini'] };
  assert.equal(await toldOf([{ ...guide, id: 'old' }, { ...run, parts, splits: [{ at: 2, message: 'guide' }] }, read], 0), legacy);
  assert.equal(await toldOf([{ ...run, parts, questionCuts: card('peer', 1) }, { ...peer, role: 'system' }]), legacy);
  // A stretch that says nothing is left out, and does not split the run it comes between.
  const reads = { type: 'tool', id: 'r', name: 'Read', detail: 'r.ts', status: 'ok' };
  const quiet = { ...peer, parts: [reads, say('REPLY')], splits: [{ at: 1, message: 'guide' }] };
  assert.equal(await toldOf([{ ...run, parts, questionCuts: card('peer', 1) }, quiet, guide]), [whole, told('CEO', 'STEER'), told('Codex', 'REPLY')].join('\n'));
});

test('P01S21C02: the stretches of a run share its limits, a plan lists its tasks once', async () => {
  const run = { id: 'run', role: 'agent', agent: 'claude', status: 'done', createdAt: 0 };
  const guide = (id: string) => ({ id, role: 'user', steered: ['claude'], parts: [say(id)], status: 'done', createdAt: 0 });
  const splits = [{ at: 8, message: 'one' }, { at: 16, message: 'two' }];
  const files = (from: number) => Array.from({ length: 7 }, (_, i) => edited('f' + (from + i)));
  const names = (from: number, to: number) => files(from).slice(0, to).map((f) => f.detail).join(', ');
  const long = await toldOf([{ ...run, parts: [say('x'.repeat(3000)), ...files(0), say('y'.repeat(3000)), ...files(7), say('z')], splits }, guide('one'), guide('two')]);
  assert.equal(long, [
    told('Claude', 'x'.repeat(3000), names(0, 7)), told('CEO', 'one'),
    told('Claude', 'y'.repeat(998) + '\n…[truncated]', names(7, 5)), told('CEO', 'two'),
  ].join('\n'));
  // Cut exactly where the whole text would be: the blank line between two stretches counts.
  const pair = (second: number) => toldOf([{ ...run, parts: [say('x'.repeat(3000)), say('y'.repeat(second))], splits: [{ at: 1, message: 'one' }] }, guide('one')]);
  for (const [second, shown] of [[998, 'y'.repeat(998)], [999, 'y'.repeat(998) + '\n…[truncated]']] as const) {
    assert.equal(await pair(second), [told('Claude', 'x'.repeat(3000)), told('CEO', 'one'), told('Claude', shown)].join('\n'));
  }
  // A file changed again later takes no second place in the list.
  const again = await toldOf([{ ...run, parts: [...files(0), ...files(4), edited('f3'), edited('last')], splits: [{ at: 14, message: 'one' }] }, guide('one')]);
  assert.equal(again, [told('Claude', '', files(0).concat(files(4)).map((f) => f.detail).filter((f, i, all) => all.indexOf(f) === i).join(', ')), told('CEO', 'one'), told('Claude', '', 'last.ts')].join('\n'));
  const plan = { ...run, kind: 'plan', plan: [{ id: 'T1', agent: 'codex', title: 'Do it', status: 'done' }], splits: [{ at: 1, message: 'one' }] };
  const tasks = '\n\nTasks:\n- T1 → Codex: Do it';
  assert.equal(await toldOf([{ ...plan, parts: [say('Why'), say('How\n\n```team-plan\n{}\n```')] }, guide('one')]),
    [told('Claude, team plan', 'Why'), told('CEO', 'one'), told('Claude, team plan', 'How' + tasks)].join('\n'));
  assert.equal(await toldOf([{ ...plan, parts: [say('Why')] }, guide('one')]),
    [told('Claude, team plan', 'Why'), told('CEO', 'one'), told('Claude, team plan', tasks)].join('\n'));
});

test('P01S21C02: a side question reads a run still going in the same order, the next member after it too', async () => {
  const { calls, conv, send } = memberSession();
  const job = send('@claude work');
  calls[0].emit({ kind: 'text', delta: 'START' });
  await send('@claude STEER', true);
  await eventually(() => conv.messages.some((m) => m.steered), 'steer received');
  calls[0].emit({ kind: 'text', delta: 'END', newBlock: true });
  const side = send('@gemini aside', true);
  await eventually(() => calls.length === 2, 'side question');
  const live = 'Claude (still working: what it has written so far)';
  assert.ok(calls[1].req.prompt.includes([told(live, 'START'), told('CEO', '@claude STEER'), told(live, 'END')].join('\n')));
  calls[1].finish('ASIDE');
  await side;
  calls[0].finish('START\n\nEND');
  await job;
  const next = send('@codex next');
  await eventually(() => calls.length === 3, 'next member');
  assert.ok(calls[2].req.prompt.includes([told('Claude', 'START'), told('CEO', '@claude STEER'), told('Claude', 'END')].join('\n')));
  calls[2].finish();
  await next;
});

test('P01S23C02: Codex shows its image tool at work and hands over each finished picture', async () => {
  const fake = fakeCodex({ scripts: { draw: [
    { draw: { savedPath: 'C:\\art\\one.png' } }, { draw: { status: 'failed', failure: { message: 'refused' }, savedPath: 'C:\\art\\no.png' } }, { draw: {} },
    { say: 'Done.' }, { done: true },
  ] } });
  const events: AgentEvent[] = [];
  const out = await new CodexAdapter(() => fake.bin).run({ prompt: 'draw', cwd: fake.dir, autonomy: 'auto' }, (e) => events.push(e), new AbortController().signal);
  assert.equal(out.text, 'Done.');
  assert.deepEqual(events.flatMap<unknown>((e) => e.kind === 'tool' ? [e.name] : e.kind === 'tool_done' ? [e.ok] : e.kind === 'image' ? [e.path] : []),
    ['ImageGeneration', true, 'C:\\art\\one.png', 'ImageGeneration', false, 'ImageGeneration', true]);
});

test('P01S23C02: Gemini hands over only the pictures its session folder gained in this run, before it goes on or asks', async (t) => {
  const old = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  t.after(() => { for (const [k, v] of Object.entries(old)) v === undefined ? delete process.env[k] : process.env[k] = v; });
  process.env.HOME = process.env.USERPROFILE = mkdtempSync(join(tmpdir(), 'harness-agy-home-'));
  const brain = (name: string, session = 'S-new') => '.gemini/antigravity-cli/brain/' + session + '/' + name;
  const tool = (id: string, status: string) => ({ update: { sessionUpdate: 'tool_call', toolCallId: id, kind: 'other', title: 'Image Generator', status } });
  const end = { reply: { stopReason: 'end_turn' } };
  const fake = fakeAcp({
    draws: { [brain('printed.jpg', 'P-new')]: '5' },
    turns: [
      // Another tool ends while the picture is being written: nothing is handed over until the last one is done.
      [tool('a', 'in_progress'), tool('b', 'in_progress'), { files: { [brain('one.jpg')]: '1', [brain('scratch/draft.png')]: 'x', [brain('.system_generated/logs/media/seen.png')]: 'x', [brain('plan.md')]: 'x' } },
        tool('b', 'completed'), said('Meanwhile.'), tool('a', 'completed'), said('First.'),
        tool('c', 'in_progress'), { files: { [brain('two.jpg')]: '2' } }, tool('c', 'completed'), geminiForm(1), formDone(1), said('Picked.'), end],
      [said('Nothing new.'), end],
      [tool('d', 'in_progress'), { files: { [brain('one.jpg')]: 'redrawn' } }, tool('d', 'completed'), end],
    ],
  });
  const run = async (extra: object) => {
    const shown: string[] = [];
    const askUser = async (_: unknown, send: (reply: unknown) => boolean) => { shown.push('?'); send({ answers: { q1: { options: ['1'] } } }); };
    const out = await new GeminiAdapter(() => fake.bin).run({ prompt: 'x', cwd: fake.dir, autonomy: 'full', askUser, ...extra } as unknown as RunRequest, (e) => {
      if (e.kind === 'text') shown.push(e.delta);
      if (e.kind === 'image') shown.push(basename(e.path));
    }, new AbortController().signal);
    return { shown, out };
  };
  assert.deepEqual((await run({})).shown, ['Meanwhile.', 'one.jpg', 'First.', 'two.jpg', '?', 'Picked.']);
  assert.deepEqual((await run({ sessionId: 'S-new' })).shown, ['Nothing new.'], 'the earlier pictures stay with the earlier reply');
  assert.deepEqual((await run({ sessionId: 'S-new' })).shown, ['one.jpg'], 'drawn again under the same name');
  assert.deepEqual((await run({ autonomy: 'readonly', askUser: undefined })).shown, ['printed.jpg', 'print ok'], 'print mode too');
});

test('P01S23C02: a reply keeps its pictures where they were made, and colleagues are told the files', async () => {
  const { calls, conv, send, session } = memberSession();
  const job = send('@codex draw');
  calls[0].emit({ kind: 'text', delta: 'Drawing.' });
  for (const path of ['a.png', 'a.png', 'b.png']) calls[0].emit({ kind: 'image', path });
  calls[0].emit({ kind: 'text', delta: '@claude done', newBlock: true });
  calls[0].finish('Drawing.\n\n@claude done');
  await eventually(() => calls.length === 2, 'handoff');
  const msg = conv.messages[1];
  assert.deepEqual(msg.parts, [say('Drawing.'), { type: 'image', path: 'a.png' }, { type: 'image', path: 'b.png' }, say('@claude done')]);
  assert.equal(messageText(msg), 'Drawing.\n\n@claude done');
  assert.ok(calls[1].req.prompt.includes('done\n(generated images: a.png, b.png)'), calls[1].req.prompt);
  calls[1].finish();
  await job;
  const review = session.orch.review(msg.id, session.prefs, 'gemini');
  await eventually(() => calls.length === 3, 'review');
  assert.ok(calls[2].req.prompt.includes('(generated images: a.png, b.png)'));
  calls[2].finish();
  await review;

  const run = { id: 'run', role: 'agent', agent: 'claude', status: 'done', createdAt: 0 };
  const image = (path: string) => ({ type: 'image', path });
  assert.equal(await toldOf([{ ...run, parts: [edited('a'), image('x.png')] }]), '[Claude] : \n(edited files: a.ts)\n(generated images: x.png)\n');
  assert.equal(await toldOf([{ ...run, parts: [image('x.png')] }]), '[Claude] : \n(generated images: x.png)\n', 'a reply without a word still tells where the picture is');
  // A picture drawn before steering stays above the guide, one drawn after it goes below.
  const guide = { id: 'guide', role: 'user', parts: [say('STEER')], status: 'done', createdAt: 0 };
  assert.equal(await toldOf([{ ...run, parts: [image('x.png'), image('y.png')], splits: [{ at: 1, message: 'guide' }] }, guide]),
    ['[Claude] : \n(generated images: x.png)\n', '[CEO] : STEER\n', '[Claude] : \n(generated images: y.png)\n'].join('\n'));
});

test('P01S20C01: core never imports or re-exports host code, including types', () => {
  // Inspect the source: bundling removes type-only references and unused exports.
  const ts: typeof import('typescript') = createRequire(__filename)('typescript');
  const core = resolve(__dirname, '../src/core');
  const host = resolve(core, '../host');
  const violations: string[] = [];
  for (const name of readdirSync(core, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(name)) continue;
    const file = join(core, name);
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
    function visit(node: import('typescript').Node): void {
      let ref: import('typescript').Node | undefined;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) ref = node.moduleSpecifier;
      else if (ts.isExternalModuleReference(node)) ref = node.expression;
      else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) ref = node.argument.literal;
      else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) ref = node.arguments[0];
      if (ref && ts.isStringLiteralLike(ref)) {
        const path = resolve(dirname(file), ref.text);
        if (path === host || path.startsWith(host + sep)) violations.push(name + ' -> ' + ref.text);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.deepEqual(violations, []);
});

// Set HARNESS_PROCESS_SOAK=1 for five minutes of alternating between two live pages.
test('P01S20C01: a shared Codex belongs to both pages, an independent CLI only to its caller',
  { skip: !supportsHistoryLock() }, async (ctx) => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-pids-'));
    const hold = join(dir, 'hold');
    const fake = fakeCodex({ scripts: {
      A: [{ say: 'active' }, { waitInterrupt: true }],
      B: [{ say: 'active' }, { hold }, { say: 'finished' }, { done: true }],
    } });
    const codex = new CodexAdapter(() => fake.bin);
    const history = new SharedHistory(dir, 'profile', () => {}, dir);
    const other = new SharedHistory(dir, 'profile', () => {}, dir);
    ctx.after(() => {
      codex.dispose();
      history.dispose();
      other.dispose();
      rmSync(dir, { recursive: true, force: true });
      rmSync(fake.dir, { recursive: true, force: true });
    });
    await history.init();
    await other.init();
    const [a, b] = [newConversation(), newConversation()];
    const marker = (page: Conversation) => join(history.dir, page.id + '.active');
    const pids = (page: Conversation): number[] => JSON.parse(readFileSync(marker(page), 'utf8'));
    const soak = process.env.HARNESS_PROCESS_SOAK === '1';
    const start = performance.now();
    let cycles = 0;
    do {
      const stop = new AbortController(), finish = new AbortController();
      const events: AgentEvent[][] = [[], []];
      const run = (page: Conversation, prompt: string, signal: AbortSignal, seen: AgentEvent[]) =>
        history.use(page, async () => {
          const out = await codex.run({ prompt, cwd: dir, autonomy: 'auto' }, e => seen.push(e), signal);
          if (prompt === 'A') assert.equal(out.error, t().cli.stopped);
          else assert.equal(out.text, 'active\n\nfinished');
        });
      const first = run(a, 'A', stop.signal, events[0]);
      let second: Promise<boolean> | undefined;
      try {
        await eventually(() => streamedText(events[0]) === 'active', 'A starts the server');
        second = run(b, 'B', finish.signal, events[1]);
        await eventually(() => streamedText(events[1]) === 'active', 'B joins the server');
        const server = fake.log().filter(m => m.pid).at(-1).pid;
        assert.ok(running(server));
        for (const page of [a, b]) assert.deepEqual(pids(page), [process.pid, server]);
        let child = 0, emitted = 0;
        await history.nested(a, async () => {
          const result = await runJsonl(process.execPath, ['-e', 'console.log(process.pid); process.stdin.resume()'],
            { cwd: dir, signal: stop.signal, onStdin(pipe) {
              const active = pids(a);
              pipe.end();
              child = active[2];
              assert.deepEqual(active, [process.pid, server, child]);
              assert.deepEqual(pids(b), [process.pid, server]);
            } }, line => emitted = Number(line));
          assert.equal(emitted, child);
          assert.equal(result.code, 0);
          assert.ok(child && !running(child));
          assert.deepEqual(pids(a), [process.pid, server]);
        });
        if (soak) await new Promise(r => setTimeout(r, 3000));
        stop.abort();
        assert.ok(await first);
        assert.ok(!existsSync(marker(a)));
        assert.deepEqual(pids(b), [process.pid, server]);
        assert.equal(await other.use(b, async () => assert.fail('B is still writing')), false);
        if (soak) await new Promise(r => setTimeout(r, 3000));
        writeFileSync(hold, '');
        assert.ok(await second);
        await eventually(() => !running(server), 'server exits with B');
        assert.ok(!existsSync(marker(a)) && !existsSync(marker(b)));
        rmSync(hold);
        cycles++;
        if (soak) console.log({ cycles, server, child, active: 'A: 2+1-1 -> 0, B: 2 -> 0' });
      } finally {
        stop.abort();
        finish.abort();
        await Promise.allSettled([first, second]);
      }
    } while (soak && (performance.now() - start < 300_000 || cycles < 50));
    const log = fake.log();
    assert.equal(log.filter(m => m.pid).length, cycles);
    assert.equal(log.filter(m => m.method === 'turn/start').length, 2 * cycles);
    assert.equal(log.filter(m => m.method === 'turn/interrupt').length, cycles);
    if (soak) ctx.diagnostic(JSON.stringify({ cycles, requests: log.filter(m => m.method && m.id != null).length,
      turns: 2 * cycles, elapsedMs: performance.now() - start }));
  });

test('P01S20C01: tracking follows nested work across waits and propagates failures', async () => {
  const a: number[] = [], b: number[] = [], inner: number[] = [];
  const child = (pid?: number, exitCode: number | null = null, signalCode: string | null = null) =>
    ({ pid, exitCode, signalCode } as ChildProcess);
  const failure = new Error('write failed');
  const first = withProcessTracking(p => a.push(p.pid!), async () => {
    await Promise.resolve();
    trackChild(child(1));
    assert.deepEqual([a, b], [[1], [7]]);
    const value = await withProcessTracking(p => inner.push(p.pid!), async () => {
      await Promise.resolve();
      trackChild(child(2));
      return 7;
    });
    assert.equal(value, 7);
    await assert.rejects(withProcessTracking(() => { throw failure; }, async () => {
      await Promise.resolve();
      trackChild(child(3));
    }), e => e === failure);
    trackChild(child(4));
    trackChild(child());
    trackChild(child(5, 0));
    trackChild(child(6, null, 'SIGTERM'));
  });
  await withProcessTracking(p => b.push(p.pid!), async () => {
    trackChild(child(7));
    await first;
    trackChild(child(8));
  });
  trackChild(child(9));
  assert.deepEqual([a, b, inner], [[1, 4], [7, 8], [2]]);
});

test('P01S20C01: standalone output and spawn errors survive without a trackable PID', async () => {
  const opts = { cwd: WS, signal: new AbortController().signal };
  let line = '';
  const out = await runJsonl(process.execPath, ['-e', 'console.log(42)'], opts, text => line = text);
  assert.equal(out.code, 0);
  assert.equal(line, '42');
  const seen: ChildProcess[] = [];
  const missing = await withProcessTracking(p => seen.push(p), () =>
    runJsonl(join(WS, 'absent-process-tracking-cli'), [], opts, () => {}));
  assert.deepEqual(seen, []);
  assert.match(missing.stderr, /ENOENT/);
});

test('a CLI that ended is not waited on for a program it left holding the output, and its last line still counts', async () => {
  // The CLI starts a program on its own that keeps the same output for 30 s, prints its id, then a last line without
  // a newline, and ends. One that isn't on its own ends with the CLI on Windows.
  const cli = "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit', detached: true }); c.unref(); console.log(c.pid); process.stdout.write('done')";
  const lines: string[] = [];
  const started = Date.now();
  const out = await runJsonl(process.execPath, ['-e', cli], { cwd: WS, signal: new AbortController().signal }, (line) => lines.push(line));
  const left = Number(lines[0]);
  try {
    assert.equal(out.code, 0);
    assert.deepEqual(lines.slice(1), ['done']);
    assert.ok(Date.now() - started < 10_000, `waited ${Date.now() - started} ms`);
  } finally {
    // 0 would signal a whole process group on Linux.
    if (Number.isSafeInteger(left) && left > 0) try { process.kill(left); } catch { /* gone */ }
  }
});

test('a local server never takes a port fetch refuses', async () => {
  const server = createServer();
  const seen: number[] = [];
  // The first port handed out stands for a refused one.
  const port = await listenLocal(server, (p) => (seen.push(p), seen.length === 1));
  try {
    assert.deepEqual([seen.length, port, (server.address() as { port: number }).port], [2, seen[1], seen[1]]);
  } finally {
    server.close();
  }
});

test('a tab shows its number, a name that fits and the status only when it needs the user (P01S34 D4)', () => {
  assert.deepEqual(['登入驗證', 'OpenCode酒館', '15款TTS評測', 'Login checks', 'Проверка входа', '🍵 茶'].map(textWidth), [4, 6, 5.5, 6, 7, 2.5]);
  assert.deepEqual([fitWidth('剛好十二個字的第一句話喔', 12), fitWidth('這一句話比十二個字還要再長一點', 12)], ['剛好十二個字的第一句話喔', '這一句話比十二個字還要…']);
  assert.deepEqual([1, 6, 7, 365, undefined].map(chatColor), [CHAT_COLORS[0], CHAT_COLORS[5], CHAT_COLORS[0], CHAT_COLORS[4], NO_COLOR]);

  // An emoji is one character however it is put together.
  assert.deepEqual(['API錯誤處理調整✅', 'API錯誤處理調整🍵', '登入驗證👩‍💻調整', '✔️1️⃣🇹🇼', '©2026'].map(textWidth), [8.5, 8.5, 7, 3, 3]);
  assert.equal(fitWidth('一二三四五六七八九十👩‍💻👩‍💻👩‍💻', 12), '一二三四五六七八九十👩‍💻…');
  // Only names that reach someone go, with what sets them off from the task.
  setLooks({ codex: { aliases: ['助手'] } });
  try {
    assert.deepEqual(
      ['@Claude，修正登入失敗 補測試', '@scope/pkg 更新失敗', '@claude @codex、@all: compare', '@助手怎麼看這個', '@nobody 在嗎', '@Claude', '請 @claude 看一下', '@claude.example 掛了'].map(withoutAddressees),
      ['修正登入失敗 補測試', '@scope/pkg 更新失敗', 'compare', '怎麼看這個', '@nobody 在嗎', '@Claude', '請 @claude 看一下', '@claude.example 掛了'],
    );
  } finally {
    setLooks({});
  }

  const words = { running: 'R', waiting: 'W', done: 'D', stopped: 'S', error: 'E', interrupted: 'I' };
  const ask = { id: 'q', role: 'user', parts: [], status: 'done', createdAt: 0 } as unknown as ChatMessage;
  const conv = (status?: ChatMessage['status'], more: Partial<Conversation> = {}, msg: Partial<ChatMessage> = {}) => ({
    title: '@Claude @Codex 幫我看一下登入過期之後為什麼沒有跳回去', messages: [ask, ...(status ? [{ ...ask, id: 'a', role: 'agent' as const, status, ...msg }] : [])], ...more,
  });
  const title = (c: ReturnType<typeof conv>, number?: number, running = false) => tabTitle(c, { number, running, untitled: 'AI Team', words });
  const work = { work: { name: '登入驗證', round: 1 } };
  assert.deepEqual(
    [
      title(conv('streaming', work), 1, true),
      title(conv('done', work), 12),
      title(conv('stopped', work), 365),
      title(conv('error', work), 1),
      title(conv('stopped', work, { interrupted: true }), 1),
      title(conv('streaming', work, { questions: [{ status: 'waiting' }] as never }), 1, true),
      title(conv('stopped', work)),
      title(conv(), 2),
      title(conv('done', { ...work, name: 'The name the user gave this chat' }), 3),
      title({ ...conv(), messages: [] }),
    ],
    ['#1 登入驗證', '#12 登入驗證', '#365 登入驗證 · S', '#1 登入驗證 · E', '#1 登入驗證 · I', '#1 登入驗證 · W', '登入驗證 · S', '#2 幫我看一下登入過期之後…', '#3 The name the user gave t…', 'AI Team'],
  );
  const states = [undefined, 'running', 'waiting', 'done', 'stopped', 'error', 'interrupted'] as const;
  // The `id` names the status for the tests, so it can't count as a difference the user sees.
  const drawn = (svg: string) => ({ shape: svg.replace(/ id="\w+"|#\w{6}/g, ''), colors: [...new Set(svg.match(/#\w{6}/g))] });
  for (const theme of ['light', 'dark'] as const) {
    assert.equal(new Set(states.map((s) => drawn(tabIcon(s, 1)[theme]).shape)).size, states.length, 'the shape alone tells the status');
    for (const s of states) {
      // The chat's color, or grey without a number. Only what needs the user looks the same in every chat.
      const colors = [1, 2, 7, undefined].map((n) => drawn(tabIcon(s, n)[theme]).colors);
      const alert = s && ALERT_COLORS[s];
      assert.deepEqual(colors, (alert ? [alert, alert, alert, alert] : [CHAT_COLORS[0], CHAT_COLORS[1], CHAT_COLORS[0], NO_COLOR]).map((c) => [c[theme]]), `${s} ${theme}`);
      const svg = tabIcon(s, 1)[theme];
      assert.ok(!svg.includes('<animate'), 'a moving icon repaints without a pause');
      assert.ok(!svg.includes('currentColor'), 'an icon file does not follow the theme');
    }
  }
  assert.deepEqual(Object.keys(ALERT_COLORS), ['waiting', 'error']);
});

test('C02 record: include only public saved content, and rank speakers by completion', () => {
  const msg = (agent: string, text: string, at: number, extra: Partial<ChatMessage> = {}): ChatMessage => ({
    id: String(at), role: agent ? 'agent' : 'user', agent: agent || undefined,
    parts: [{ type: 'text', text }], status: 'done', createdAt: at, ...extra,
  });
  const q = { id: 'yes', prompt: 'public?', options: [{ id: 'x', label: 'selected' }, { id: 'y', label: 'LEAK' }], multiple: false, allowOther: true };
  const card = { id: 'public', status: 'answered' as const, questions: [q, { ...q, id: 'no', secret: true, prompt: 'LEAK' }],
    answers: { yes: { options: ['x'], text: 'note' }, no: { options: [], text: 'LEAK' } } };
  const lead = msg('claude', 'explain\n<!-- work: LEAK -->\n<!-- next: LEAK -->\n```team-plan\nLEAK\n```', 2, { kind: 'plan', endedAt: 6 });
  lead.parts.push({ type: 'tool', name: 'TodoWrite', status: 'ok', id: 't', detail: 'LEAK' });
  lead.parts.push(...Array.from({ length: 13 }, (_, i): ToolPart => ({
    type: 'tool', name: 'Edit', id: String(i), detail: i === 12 ? 'LEAK' : 'file-' + i, status: 'ok',
  })), { type: 'tool', name: 'Read', id: 'r', detail: 'LEAK', status: 'ok' });
  const messages = [
    msg('', 'request\n\n`src/LEAK.txt`\n`C:/LEAK.png`', 1), lead,
    msg('codex', 'answer', 3, { questions: [card, { ...card, id: 'outside', member: { target: 'reader', chat: { number: 4 } },
      questions: [{ ...q, prompt: 'LEAK' }] }] }),
    msg('gemini', 'LEAK', 7, { status: 'streaming' }), msg('failed', 'LEAK', 8, { status: 'error' }),
    msg('stopped', 'LEAK', 9, { status: 'stopped' }), msg('', 'LEAK', 10, { role: 'system' }),
    msg('secret', '', 11, { questions: [{ ...card, questions: [card.questions[1]] }] }),
    msg('reader', '', 12, { questions: [{ ...card, member: { target: 'other', chat: { number: 2 } } }] }),
    msg('silent', '<!-- work: LEAK -->', 13), msg('asking', '', 14, { questions: [{ ...card, status: 'waiting' }] }),
  ];
  const record = chatRecord({ messages });
  assert.deepEqual(chatSpeakers({ messages }), ['asking', 'claude', 'codex', 'stopped', 'failed']);
  assert.doesNotMatch(record.text, /LEAK/);
  assert.match(record.text, /request.*answer.*public\?.*selected note.*explain.*file-11/s);
  assert.deepEqual([record.until, record.from, record.omitted], [6, undefined, false]);
});

test('C02 record: spend 24k on newest rounds first, including headers, gaps, cuts and steers', () => {
  const msg = (at: number, text: string, agent?: string): ChatMessage => ({
    id: String(at), role: agent ? 'agent' : 'user', agent, parts: [{ type: 'text', text }], createdAt: at, status: 'done',
  });
  const read = (...messages: ChatMessage[]) => chatRecord({ messages });
  const block = '字'.repeat(13_000);
  const middle = msg(4, 'extra' + block, 'codex');
  const keep = [msg(3, 'second'), middle, msg(5, 'second end', 'claude'), msg(6, 'third'), msg(7, 'third end' + block, 'codex')];
  const full = read(...keep);
  assert.equal(full.from, undefined);
  assert.match(full.text, /second.*略去部分中間回覆.*second end.*third.*third end/s);
  const long = read(msg(1, 'first'), msg(2, block, 'claude'), ...keep);
  assert.deepEqual([long.from, long.until, long.omitted], [3, 7, true]);
  assert.doesNotMatch(long.text, /first|extra/);
  assert.ok(long.text.length <= 24_000);
  const paste = msg(8, 'head' + block.repeat(3) + 'tail');
  const steer = { ...msg(10, 'new instruction'), steered: ['codex'] };
  const reply = { ...msg(9, 'start' + block.repeat(3) + 'end', 'codex'), endedAt: 11 };
  for (const status of ['streaming', 'done'] as const) {
    const partial = read(msg(1, 'old'), paste, { ...reply, status }, steer);
    assert.equal(partial.text.length, 24_000);
    assert.match(partial.text, /head.*中間已略去.*tail.*new instruction/s);
    assert.equal(partial.from, 8);
    assert.equal(partial.until, status === 'done' ? 11 : 10);
    if (status === 'done') assert.match(partial.text, /instruction.*start.*中間已略去.*end$/s);
    else assert.doesNotMatch(partial.text, /start/);
  }
  assert.match(read(msg(1, 'older'), msg(1, 'recent')).text, /older.*recent/s);
  const exact = 'x'.repeat(24_001 - read(msg(1, 'x')).text.length);
  assert.equal(read(msg(1, exact)).omitted, false);
  const oneOver = read(msg(1, exact + 'y'));
  assert.equal(oneOver.text.length, 24_000);
  assert.match(oneOver.text, /x…（中間已略去）x+y$/);
});

test('C02 links: match full aliases by number, skip self and plain issue numbers', () => {
  const names = { 1: ['own'], 2: chatAliases({ name: 'renamed', work: 'data', title: '@claude first' }), 3: ['data'] };
  const text = '#1 own, #2 renamed, #2 data, #2 first, #3 data, #3 first, 必修 #2';
  assert.deepEqual(chatLinks(text, names, 1).map(l => text.slice(l.start, l.end)), ['#2 renamed', '#2 data', '#2 first', '#3 data']);
});

/** The draft without its view: what is typed, picked, pasted and undone, and which stretches are chips. */
function chipDraft(doc = '', saved: Parameters<typeof chips>[1] = []) {
  const names = new Map([['2', '資料表改版'], ['6', '文件整理'], ['7', '請 @all 看一下']]);
  const rows = [...names].map(([number, name]) => ({ number: Number(number), name }));
  const kind = chatKind(names);
  let state = EditorState.create({ doc, selection: { anchor: doc.length }, extensions: [history(), chips({ chat: kind }, saved), chatTags] });
  const apply = (spec: TransactionSpec) => { state = state.update(spec).state; };
  const step = (run: typeof undo) => run({ state, dispatch: (tr) => { state = tr.state; } });
  const put = (text: string, more: TransactionSpec) => {
    const { from, to } = state.selection.main;
    apply({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, ...more });
  };
  return {
    apply, step, put, kind, rows,
    state: () => state,
    /** As the composer does: each character on its own, and a number ended by one is settled at once. */
    type(text: string) {
      for (const char of text) {
        put(char, { userEvent: 'input.type' });
        const at = state.selection.main.head - 1;
        const tag = endsTag(char) && openTag(state, at);
        if (!tag || !/^\d+$/.test(tag.query)) continue;
        apply({ effects: holdTag.of(tag.start) });
        apply(settleTag(state, kind, rows, tag.start));
      }
    },
    /** The text, chips in brackets and the caret as |. */
    read() {
      let text = state.doc.toString();
      const marks = [[state.selection.main.head, '|'] as const, ...chipsIn(state).flatMap((c) => [[c.from, '['], [c.to, ']']] as const)];
      for (const [at, mark] of marks.sort((a, b) => b[0] - a[0])) text = text.slice(0, at) + mark + text.slice(at);
      return text;
    },
    sent: () => sentText(state.doc.toString(), chipsIn(state)),
  };
}

test('P01S36 picture chips: substitute a picture before separating it from the next word', () => {
  const c = { from: 1, to: 8, kind: 'file', key: 'a.png', label: '圖片 1' };
  assert.equal(sentText('把`a.png`變大', [c], (chip) => chip.label), '把圖片 1 變大');
  const command = sentText('@claude /x `a.png`', [{ ...c, from: 11, to: 18 }]);
  assert.deepEqual(parseNativeCommand(command), { mention: 'claude', name: 'x', args: '`a.png`' });
});

test('P01S36 picture chips: file order follows the document through edits, deletion, paste and undo', () => {
  const known = new Set(['a.png', 'b.jpg', 'src/styles.css']);
  let state = EditorState.create({ doc: '把按鈕改成', extensions: [history(), chips({ file: fileKind(known, '圖片') })] });
  const apply = (spec: TransactionSpec) => { state = state.update(spec).state; };
  const back = () => undo({ state, dispatch: (tr) => { state = tr.state; } });
  const body = () => fileBody(state.doc.toString(), chipsIn(state), '圖片');
  const labels = () => attached(chipsIn(state)).map((c) => [c.key, c.label]);
  apply(insertFiles(state, 1, ['a.png']));
  apply(insertFiles(state, state.doc.length, ['b.jpg', 'src/styles.css', 'a.png']));
  assert.deepEqual(labels(), [['a.png', '圖片 1'], ['b.jpg', '圖片 2'], ['src/styles.css', 'styles.css']]);
  const original = '把圖片 1 按鈕改成圖片 2 `src/styles.css` 圖片 1\n\n`a.png`\n`b.jpg`';
  assert.equal(body(), original);
  apply(insertFiles(state, 0, ['c.png']));
  assert.deepEqual(labels().slice(0, 3), [['c.png', '圖片 1'], ['a.png', '圖片 2'], ['b.jpg', '圖片 3']]);
  back();
  assert.equal(body(), original);
  apply({ changes: chipsIn(state).filter((c) => c.key === 'a.png').map(({ from, to }) => ({ from, to })) });
  assert.deepEqual(labels(), [['b.jpg', '圖片 1'], ['src/styles.css', 'styles.css']]);
  assert.equal(body(), '把 按鈕改成圖片 1 `src/styles.css`\n\n`b.jpg`');
  back();
  assert.equal(body(), original);
  apply({ changes: { from: 0, insert: '`unknown.png` `b.jpg`' }, userEvent: 'input.paste' });
  assert.deepEqual(labels()[0], ['b.jpg', '圖片 1']);
  assert.ok(body().startsWith('`unknown.png` 圖片 1 把圖片 2'));
});

test('P01S36 picture chips: taking a message back only restores numbered references if the whole message round trips', () => {
  const tail = '\n\n`a.png`\n`b.jpg`';
  const good = '把圖片 1 的按鈕改成圖片 2 那樣，樣式在 `src/styles.css`。圖片 1 和圖片 30。' + tail;
  const known = new Set(['src/styles.css']);
  const restored = takeBack(good, known, '圖片');
  assert.deepEqual(restored.chips.map((c) => c.key), ['a.png', 'b.jpg', 'src/styles.css', 'a.png']);
  assert.equal(fileBody(restored.text, restored.chips, '圖片'), good);
  const title = '把標題改成「圖片 2」，樣式照 圖片 1 和 圖片 2。';
  const safe = takeBack(title + tail, known, '圖片');
  assert.equal(safe.text, title + ' `a.png` `b.jpg`');
  assert.deepEqual(safe.chips.map((c) => c.key), ['a.png', 'b.jpg']);
  assert.equal(fileBody(safe.text, safe.chips, '圖片'), title + ' 圖片 1 圖片 2' + tail);
  assert.equal(takeBack('舊版' + tail, known, '圖片', ['a.png']).text, '舊版 `b.jpg`');
  // A title in the same order as the actual reference is indistinguishable until the next edit.
  const exactTitle = '標題「圖片 1」，照圖片 1。\n\n`a.png`';
  const ambiguous = takeBack(exactTitle, known, '圖片');
  assert.equal(fileBody(ambiguous.text, ambiguous.chips, '圖片'), exactTitle);
  assert.deepEqual(ambiguous.chips.map((c) => c.key), ['a.png', 'a.png']);
  const old = restoreFiles({ text: '草稿', attachments: ['a.png', 'src/styles.css'] });
  assert.deepEqual(restoreFiles(restoreFiles(old)), old);
  assert.deepEqual(old.attachments, []);
  assert.equal(old.text, '草稿 `a.png` `src/styles.css`');
  assert.equal(fileBody(old.text, old.chips, 'Image'), '草稿 Image 1 `src/styles.css`\n\n`a.png`');
});

test('P01S36 D2: where a # opens the menu, and what ends its number', () => {
  const query = (text: string) => tagAt(text)?.query;
  for (const text of ['#2', '去問 #2', '去跟#2', '（#2', '(#2', '#2、#2', '「#2', '（https://example.org/規格）去問#2']) assert.equal(query(text), '2', text);
  for (const text of ['C#2', '##2', 'https://example.org/#2', 'https://example.org/規格#2', '#2 ', '#2，', '#2)', 'a.#2']) assert.equal(query(text), undefined, text);
  assert.equal(query('#資料'), '資料');
  assert.equal(query('#2.5'), '2.5');
  for (const char of ' \n　，。、；：！？,;:!?()（）「」') assert.ok(endsTag(char), JSON.stringify(char));
  for (const char of '.-/說a5') assert.ok(!endsTag(char), char);
});

test('P01S36 D2, D3: a number turns into a chip at a space or punctuation, one step to undo and never by itself again', () => {
  for (const [typed, read] of [
    ['修掉必修 #2 ', '修掉必修 [#2 資料表改版] |'], ['#2，', '[#2 資料表改版]，|'], ['#2,', '[#2 資料表改版],|'], ['#2\n', '[#2 資料表改版]\n|'],
    ['#2、#6 ', '[#2 資料表改版]、[#6 文件整理] |'], ['看#7 ', '看[#7] |'],
    ['#2.5 ', '#2.5 |'], ['C#2 ', 'C#2 |'], ['https://x.org/#2 ', 'https://x.org/#2 |'], ['#999 ', '#999 |'], ['#2說 ', '#2說 |'],
  ]) {
    const d = chipDraft();
    d.type(typed);
    assert.equal(d.read(), read, typed);
  }
  const d = chipDraft();
  d.type('修掉必修 #2 ');
  d.step(undo);
  assert.equal(d.read(), '修掉必修 #2 |');
  d.step(redo);
  assert.equal(d.read(), '修掉必修 [#2 資料表改版] |');
  d.step(undo);
  d.type('和 #6 ');
  assert.equal(d.read(), '修掉必修 #2 和 [#6 文件整理] |', '改回文字的那一個不再變');
  const kept = chipDraft();
  kept.type('#2');
  kept.apply({ effects: keepTag.of(0) });
  kept.type(' ');
  assert.equal(kept.read(), '#2 |');
  assert.equal(openTag(kept.state(), 2), undefined);
  kept.apply({ changes: { from: 0, to: 3 } });
  kept.type('#2 ');
  assert.equal(kept.read(), '[#2 資料表改版] |', '刪掉重打就重新算');
});

test('P01S36 D2, D4: a finished number waits once for the list, and only as long as it is one', () => {
  const wait = (edit?: (d: ReturnType<typeof chipDraft>) => void) => {
    const d = chipDraft('#2 ');
    d.apply({ effects: holdTag.of(0) });
    edit?.(d);
    return d;
  };
  const settle = (d: ReturnType<typeof chipDraft>, rows = d.rows, unreadable = false) => {
    for (const start of d.state().field(chatTags).held) d.apply(settleTag(d.state(), d.kind, rows, start, unreadable));
    return d.read();
  };
  const comma = wait((d) => d.apply({ changes: { from: 2, to: 3, insert: '，' }, selection: { anchor: 3 }, effects: holdTag.of(0) }));
  assert.deepEqual(waitingTags(comma.state()), [{ start: 0, number: '2' }]);
  assert.equal(settle(comma), '[#2 資料表改版]，|', '空格改成逗號，名稱只補一次');
  comma.step(undo);
  assert.equal(comma.state().doc.toString(), '#2，');
  for (const [what, edit, left] of [
    ['前面補了字', { from: 0, insert: 'C' }, 'C#2 '], ['少了空格', { from: 2, to: 3 }, '#2'], ['變成小數', { from: 2, to: 3, insert: '.5 ' }, '#2.5 '],
  ] as const) {
    const d = wait((d) => d.apply({ changes: edit }));
    assert.deepEqual(waitingTags(d.state()), [], what);
    settle(d);
    assert.deepEqual([d.state().doc.toString(), chipsIn(d.state())], [left, []], what);
  }
  const escaped = wait((d) => d.apply({ effects: keepTag.of(0) }));
  assert.deepEqual(waitingTags(escaped.state()), []);
  const picked = wait((d) => d.apply(pickChat(d.state(), d.kind, d.rows[0], 0, 2)));
  assert.deepEqual(waitingTags(picked.state()), [], '已經是小塊');

  // An unreadable list may lack the chat: only one that was read settles that there is none.
  const unsure = wait();
  settle(unsure, [], true);
  assert.equal(waitingTags(unsure.state()).length, 1);
  settle(unsure, []);
  assert.equal(waitingTags(unsure.state()).length, 0);
  assert.equal(settle(wait(), undefined, true), '[#2 資料表改版] |', '舊名單裡有的照樣變');
});

test('P01S36 D2, D6: a chat picked from the menu brings one space, and what is sent has its name alone', () => {
  const pick = (before: string, after: string, end = before.length) => {
    const d = chipDraft(before + after);
    const start = before.lastIndexOf('#');
    d.apply(pickChat(d.state(), d.kind, d.rows[0], start, end));
    return d;
  };
  assert.equal(pick('去跟#2', '').read(), '去跟[#2 資料表改版] |');
  assert.equal(pick('去跟#資料', '的欄位').read(), '去跟[#2 資料表改版] |的欄位');
  assert.equal(pick('去跟#2', ' 說').read(), '去跟[#2 資料表改版] |說');
  assert.equal(pick('去跟#2', '\n說').read(), '去跟[#2 資料表改版]|\n說');
  const undone = pick('去跟#2', '');
  undone.step(undo);
  assert.equal(undone.state().doc.toString(), '去跟#2');
  assert.equal(openTag(undone.state(), 4), undefined, '復原後不重開選單');

  const at = (key: string, label: string, from: number, to: number) => ({ kind: 'chat', key, label, from, to });
  assert.equal(sentText('請看#2 甲的欄位', [at('2', '甲', 2, 6)]), '請看#2 甲 的欄位');
  for (const name of ['#7 API', '#7']) {
    const sent = sentText(name + '@claude 看一下', [at('7', 'API', 0, name.length)]);
    assert.equal(sent, name + ' @claude 看一下');
    assert.deepEqual(parseMentions(sent).agents, ['claude'], '緊接小塊的點名也叫得到人');
  }
  assert.equal(sentText('#2 甲，#6 乙#7。', [at('2', '甲', 0, 4), at('6', '乙', 5, 9), at('7', '請 @all', 9, 11)]), '#2 甲，#6 乙 #7。');
  setLooks({ codex: { aliases: ['小明'] } });
  try {
    assert.equal(chatKind(new Map()).text({ kind: 'chat', key: '4', label: '問@小明' }), '#4');
  } finally {
    setLooks({});
  }
});

test('P01S36 D2, D7: a draft keeps its chips, and only what comes in whole is searched for more', () => {
  const text = '#2 資料表改版 和 #2 資料表改版';
  const saved = [{ from: 0, to: 8, kind: 'chat', key: '2', label: '資料表改版' }];
  const d = chipDraft(text, [...saved, { ...saved[0], from: 9, to: 17 }, { ...saved[0], from: 11, to: 19, kind: 'picture' }]);
  assert.equal(d.read(), '[#2 資料表改版] 和 #2 資料表改版|', '位置或種類對不上的維持文字');
  d.apply({ changes: { from: 0, insert: '@claude ' } });
  assert.deepEqual(chipsIn(d.state()), [{ ...saved[0], from: 8, to: 16 }]);
  d.put('\n\n#6 文件整理，#7 請 @all 看一下、#2 資料表改版本、#9 沒聽過', { annotations: broughtIn.of(true) });
  assert.equal(d.read(), '@claude [#2 資料表改版] 和 #2 資料表改版\n\n[#6 文件整理]，#7 請 @all 看一下、#2 資料表改版本、#9 沒聽過|');
  assert.equal(d.sent(), d.state().doc.toString(), '一個字都沒變');
  d.apply({ changes: { from: 0, to: d.state().doc.length } });
  d.put('#6 文件整理@claude', { userEvent: 'input.paste' });
  assert.equal(d.read(), '#6 文件整理@claude|', '變成小塊會多一個空格，所以維持文字');

  const cut = chipDraft(text, saved);
  cut.apply({ changes: { from: 0, to: 8 }, userEvent: 'delete.cut' });
  assert.deepEqual(chipsIn(cut.state()), []);
  cut.put('#2 資料表改版', { userEvent: 'input.paste' });
  assert.equal(cut.read(), ' 和 #2 資料表改版[#2 資料表改版]|');
  cut.step(undo);
  cut.step(undo);
  assert.deepEqual(chipsIn(cut.state()), saved);
  cut.apply({ changes: { from: 0, to: text.length, insert: '重寫' }, effects: withChips([]) });
  assert.deepEqual(chipsIn(cut.state()), []);
});

const peer = { number: 2, name: 'Schema', speakers: ['codex', 'claude'] };
const exampleChat = { ...peer, status: 'ok' as const, busy: ['codex'],
  record: { text: 'TRANSCRIPT_TOKEN', until: 100, from: 42, omitted: true } };

test('C02 roster: first, unchanged, renamed, undelivered, compacted, removed, phone and three locales', async () => {
  let peers: typeof peer[] | undefined = [peer];
  const s = memberSession('full', false, { logs: [], otherChats: async () => peers, readChat: async () => exampleChat });
  const { session, calls, adapters } = s;
  const run = async (phone = false, fail = false) => {
    const n = calls.length;
    const work = session.run({ type: 'send', text: '@claude work', phone, prefs: session.prefs }, phone);
    await eventually(() => calls.length > n, 'prompt');
    calls[n].finish('ok', fail ? 'not accepted' : undefined);
    await work;
    return calls[n].req;
  };
  const phone = await run(true);
  assert.ok(!phone.memberTool && !phone.turn?.chats && !phone.systemPrompt?.includes(prompts().chatsRule));
  const first = await run();
  assert.match(first.turn!.chats!, /#2 Schema/);
  assert.ok(first.turn!.news!.includes(prompts().chatsRule));
  assert.ok(!(await run()).turn?.chats);
  assert.ok(!(await run(true)).turn?.news);
  const again = await run();
  assert.ok(!again.turn?.news && !again.turn?.chats);
  peers = [{ ...peer, name: 'Renamed' }];
  assert.match((await run(false, true)).turn!.chats!, /Renamed/);
  assert.match((await run()).turn!.chats!, /Renamed/);
  peers = undefined;
  assert.ok(!(await run()).turn?.chats);
  peers = [{ ...peer, name: 'Renamed' }];
  assert.ok(!(await run()).turn?.chats);
  adapters.claude.listCommands = async () => [];
  adapters.claude.compact = async () => ({ ok: true });
  await session.orch.nativeCommand('@claude /compact', 'claude', 'compact', '', async () =>
    ({ command: { name: 'compact', description: '', kind: 'compact' } }), session.prefs);
  assert.equal(s.conv.sessions.claude?.chats, undefined);
  assert.match((await run()).turn!.chats!, /Renamed/);
  peers = [];
  assert.equal((await run()).turn!.chats, prompts().chatsEmpty);
  assert.ok(!(await run()).turn?.chats);
  const old = prompts();
  try {
    for (const locale of ['en', 'zh-tw', 'ru'] as const) {
      setLocale(locale);
      const input = { team: [], self: 'Solo' };
      const rules = standingRules({ ...input, across: true });
      assert.ok(rules.includes(prompts().chatsRule));
      assert.match(rules, /ListAgents/);
      assert.match(rules, {
        en: /number the user gives.*not on the list/i,
        'zh-tw': /使用者給的編號可以直接問，不在名單上也一樣。/,
        ru: /номер.*пользователь.*нет в списке/i,
      }[locale]);
      assert.ok(!standingRules(input).includes(prompts().chatsRule));
      const list = chatNotice([peer, { ...peer, number: 4, name: 'Schema backup' }]).text!;
      const clarify = { en: /ask the user.*progress/i, 'zh-tw': /問使用者.*進度/, ru: /спроси.*ходе работы/i }[locale];
      assert.match(list.split('\n')[0], clarify);
      assert.doesNotMatch(list, /1-on-1|1-на-1|一對一/);
      assert.match(chatNotice([{ ...peer, speakers: [] }]).text!, /\n- #2 Schema$/);
      assert.doesNotMatch(rules, clarify);
      assert.match(list, /#2 Schema.*\n- #4 Schema backup/);
    }
  } finally {
    for (const locale of ['en', 'zh-tw', 'ru'] as const) { setLocale(locale); if (old === prompts()) break; }
  }
});

test('hand-over: fresh requires a name and handoff, never an existing destination or a decision', async () => {
  const { handRequest } = await import('../core/jobs');
  const args = { fresh: true, name: 'Join', task: 'Continue', after: 'go' };
  assert.ok(handRequest(args));
  for (const extra of [{ name: '' }, { task: '' }, { chat: 2 }, { mode: 'stop' }, { mode: 'draft' },
    { take: true }, { mine: 'work' }, { theirs: true }, { fresh: false }])
    assert.ok(!handRequest({ ...args, ...extra }), JSON.stringify(extra));
});

test('hand-over: later and start are separate operations for existing chats only', async () => {
  const { handRequest } = await import('../core/jobs');
  const queued = { chat: 2, task: 'next', when: 'later' };
  assert.ok(handRequest(queued));
  assert.ok(handRequest({ ...queued, mine: 'first' }));
  assert.ok(handRequest({ chat: 2, start: false }));
  assert.ok(handRequest({ chat: 2, start: true, task: 'updated' }));
  for (const args of [{ ...queued, when: 'now' }, { ...queued, start: true }, { ...queued, mode: 'draft' },
    { fresh: true, name: 'new', when: 'later', task: 'new' }, { start: true }, { chat: 2, start: false, task: 'ignore' },
    { chat: 2, start: true, task: ' ' }, { chat: 2, start: true, member: 'gemini' }, { chat: 2, start: true, task: 'x'.repeat(4001) }])
    assert.ok(!handRequest(args), JSON.stringify(args).slice(0, 100));
});

test('hand-over: reminders are short and a late lookup cannot release another turn’s work', async () => {
  const { session, send, calls } = memberSession('full', false, {
    logs: [], otherChats: async () => [peer], readChat: async () => exampleChat,
  });
  const held = { id: 'held', from: { reply: 'other' }, to: { number: 2 }, task: 'START_' + 'x'.repeat(200) + '_TAIL' };
  const released: string[] = [];
  let reads = 0;
  Object.assign((session.orch as any).deps, { jobs: async () => ({}), scheduled: {
    list: async () => ++reads === 1 ? [held] : [{ ...held, id: 'parallel', to: { number: 3 } }],
    release: async (_: ChatMessage, id: string) => { released.push(id); return { sent: true }; },
  } });
  const run = send('@claude check');
  await eventually(() => calls.length === 1, 'turn');
  const { req, finish } = calls[0];
  for (const chat of [3, 2]) await new Promise<void>(resolve => req.memberTool!('hand_over',
    { chat, start: true }, () => { resolve(); return true; }));
  finish();
  await run;
  assert.deepEqual(released, ['held']);
  assert.match(req.prompt, /START_x{100}/);
  assert.doesNotMatch(req.prompt, /_TAIL/);
  assert.equal(held.task.length, 211);
});

test('direct question: the wake cannot release a different message’s older assignment to the same chat', async () => {
  const { session, calls } = memberSession('full', false, { logs: [], otherChats: async () => [peer], readChat: async () => exampleChat });
  const released: string[] = [];
  Object.assign((session.orch as any).deps, { jobs: async () => ({}), scheduled: {
    list: async () => ['UNRELATED', 'FOLLOW_UP'].map(id => ({ id, task: id, from: { message: id }, to: { number: 2 } })),
    release: async (_: unknown, id: string) => { released.push(id); return { sent: true }; },
  } });
  const run = session.orch.runJob({ job: 'question', role: 'last', afterQuestion: true, replyTo: 'FOLLOW_UP',
    who: 'claude', text: 'answered', message: 'wake', prefs: session.prefs });
  await eventually(() => calls.length === 1, 'answer returned');
  const { req, finish } = calls[0];
  assert.doesNotMatch(req.prompt, /UNRELATED/);
  assert.match(req.prompt, /FOLLOW_UP/);
  await new Promise<void>(resolve => req.memberTool!('hand_over', { chat: 2, start: true }, () => { resolve(); return true; }));
  finish();
  await run;
  assert.deepEqual(released, ['FOLLOW_UP']);
});

test('hand-over: a pending job is invisible on phone and cannot be released by a recipient, reader, answer, negotiation or retry', async () => {
  const { session, calls } = memberSession('full', false, { logs: [], otherChats: async () => [peer], readChat: async () => exampleChat });
  const attempts: string[] = [];
  const wrong = async () => { attempts.push('release'); return { sent: true }; };
  Object.assign((session.orch as any).deps, { jobs: wrong, scheduled: {
    list: async () => [{ id: 'q', to: { number: 2 }, task: 'PENDING' }], release: wrong,
  } });
  for (const role of ['phone','do','judge','take','talk','weigh','mine','answer','read','on','his','nudge'] as const) {
    const index = calls.length;
    const work = role === 'phone' ? session.run({ type: 'send', prefs: session.prefs, text: '@claude ping', phone: true }, true) :
      session.orch.runJob({ job: role, role, message: 'test-' + role, text: 'check', who: 'claude',
        to: 'claude', prefs: session.prefs, decide: wrong });
    await eventually(() => calls.length > index, role);
    const { req, finish } = calls[index];
    assert.doesNotMatch(req.prompt, /PENDING/);
    if (req.memberTool) await new Promise<void>(resolve => req.memberTool!('hand_over',
      { chat: 2, start: true }, () => { resolve(); return true; }));
    finish();
    await work;
    assert.deepEqual(attempts, [], role);
  }
});

test('hand-over: context pressure is per member, changes the roster once and only warns on desktop turns', async () => {
  const p = prompts();
  const full = { ...peer, near: ['codex'] };
  const plain = chatNotice([peer]);
  const warn = chatNotice([full], plain.key);
  assert.ok(warn.text?.includes('codex ' + p.chatNear));
  const assigned = chatNotice([{ ...full, nearOwner: 'codex' }], warn.key);
  assert.ok(assigned.text?.includes('codex ' + p.ownerNear));
  assert.ok(!warn.text?.includes('claude ' + p.chatNear));
  assert.equal(chatNotice([full], warn.key).text, undefined);
  assert.equal(chatNotice([peer], warn.key).text, plain.text);
  const { session, calls, adapters } = memberSession('full', false, { logs: [], otherChats: async () => [peer], readChat: async () => exampleChat });
  Object.assign((session.orch as any).deps, { jobs: async () => ({}) });
  Object.assign(adapters.claude, { standing: {} });
  for (const [used, limit, phone, expected] of [[69,100,false,false],[70,100,false,true],[90,100,false,true],[99,undefined,false,false],[90,100,true,false]] as const) {
    session.orch.conversation.sessions.claude = { id: 'ctx', seen: -1, context: { used, limit } };
    const n = calls.length;
    const work = session.run({ type: 'send', text: '@claude work', phone, prefs: session.prefs }, phone);
    await eventually(() => calls.length > n, 'context pressure');
    calls[n].finish();
    await work;
    assert.equal(calls[n].req.turn!.notes!.includes(p.selfNear), expected);
  }
});

test('hand-over: the rules, marks and notices follow who can send it, and a phone turn in between repeats none', async () => {
  const p = prompts();
  const { session, calls, adapters } = memberSession('full', false, { logs: [], otherChats: async () => [peer], readChat: async () => exampleChat });
  Object.assign((session.orch as any).deps, { jobs: async () => ({}) });
  Object.assign(adapters.claude, { standing: {} });
  Object.assign(adapters.codex, { standing: { tools: 'OWN_RULE', find: 'FIND_FIRST' } });
  const run = async (who: string, phone = false) => {
    const n = calls.length;
    const work = session.run({ type: 'send', text: '@' + who + ' work', phone, prefs: session.prefs }, phone);
    await eventually(() => calls.length > n, 'prompt');
    calls[n].finish();
    await work;
    return calls[n].req;
  };
  // Hand-over is available from the very first request, without waiting for another speaker.
  const alone = await run('codex');
  assert.ok(alone.memberTools?.includes('hand_over'));
  assert.ok(alone.turn!.chats!.startsWith(p.chatsList(true)));
  assert.ok(alone.systemPrompt!.includes(p.handRule));
  assert.match(p.handRule, /mode: stop/);
  assert.match(p.relayRule, /mode: stop/);
  assert.match(alone.systemPrompt!, /\[Harness\] FIND_FIRST OWN_RULE/);
  const first = await run('claude');
  assert.ok(first.systemPrompt!.includes(p.handRule) && first.turn!.chats!.startsWith(p.chatsList(true)));
  assert.equal((await run('codex')).turn!.news, '');
  // Gemini has no tools here, so it is told who can send for it. Those who can do it themselves need no such mark.
  const relay = await run('gemini');
  assert.ok(relay.systemPrompt!.includes(p.relayRule));
  assert.match(relay.systemPrompt!, /- Claude \(claude, can hand work over\)\n- Codex \(codex, can hand work over\)\n/);
  assert.doesNotMatch(first.systemPrompt!, /, can hand work over/);
  for (const who of ['claude', 'codex', 'gemini']) {
    const phone = await run(who, true);
    assert.ok(!phone.memberTools?.includes('hand_over'), who);
    assert.ok(!phone.systemPrompt!.includes('hand_over'), who);
    assert.equal(phone.turn!.news, '', who + ' on the phone');
    assert.equal((await run(who)).turn!.news, '', who + ' back at the desk');
  }
  // Only a chat that may edit is told that it can once the two have settled.
  try {
    for (const [locale, can] of [['en', /can edit files( now|,)/], ['zh-tw', /可以改檔|就能改檔/], ['ru', /можно менять|сможет менять/]] as const) {
      setLocale(locale);
      for (const read of [false, true])
        for (const text of [prompts().jobSettled('#1 A', 'TASK', 'MINE', read), prompts().jobWeigh(true, false, read)])
          assert.equal(can.test(text), !read, text);
    }
  } finally {
    setLocale('en');
  }
});

test('hand-over: without shared history neither tools nor rules offer a transfer', async () => {
  const { calls, send, adapters } = memberSession('full');
  for (const who of ['codex', 'claude']) {
    Object.assign(adapters[who], { standing: {} });
    const run = send('@' + who + ' transfer');
    const turn = calls.at(-1)!;
    assert.ok(!turn.req.memberTools?.includes('hand_over'));
    assert.doesNotMatch(turn.req.prompt + turn.req.systemPrompt, /hand_over|report_back/);
    turn.finish();
    await run;
  }
});

test('hand-over: only an accepted steering message replaces the source, never a review, fix, rerun, aside or reply to a member', async () => {
  const { session, conv, send, ask, calls } = memberSession('full', false, {
    logs: [], otherChats: async () => [peer], readChat: async () => exampleChat,
  });
  const seen: string[] = [], released: string[] = [];
  Object.assign((session.orch as any).deps, { scheduled: {
    list: async () => [{ id: 'queued', to: { number: 2 }, task: 'NEXT' }],
    release: async (m: ChatMessage) => { released.push(m.id); return { sent: true }; },
  }, jobs: async (_owner: ChatMessage, source: ChatMessage) => {
    seen.push(messageText(source));
    return { sent: true };
  } });
  const attempt = async (index: number) => {
    const tool = calls[index].req.memberTool;
    if (tool) for (const args of [{ chat: 2, start: true }, { chat: 2, task: 'other' }, { fresh: true, name: 'New', task: 'handoff' }])
      await new Promise<void>(resolve => tool('hand_over', args, () => { resolve(); return true; }));
  };
  const warmup = send('@codex start');
  await eventually(() => calls.length === 1, 'warmup');
  calls[0].finish();
  await warmup;
  const run = send('@claude first');
  await eventually(() => calls.length === 2, 'first request');
  const aside = send('@codex aside', true);
  await eventually(() => calls.length === 3, 'aside');
  await attempt(2);
  calls[2].finish();
  await aside;
  const q = ask(1);
  await eventually(() => calls.length === 4, 'answer');
  await attempt(3);
  calls[3].finish();
  await eventually(() => !!q.log.length, 'member answer');
  q.ack(true);
  await eventually(() => !session.orch.busyAgents().has('codex'), 'free');
  const work = conv.messages.find(m => m.status === 'streaming' && m.agent === 'claude')!;
  assert.ok(session.orch.hang('held', 'DO_NOT_SEND', 'claude', Date.now()));
  assert.ok(session.orch.retract('held'));
  await attempt(1);
  assert.ok(session.orch.hang('adopt', 'NEW_SOURCE', 'claude', Date.now()));
  assert.equal(await session.orch.steer('adopt', 'claude'), 'adopted');
  await attempt(1);
  calls[1].finish();
  await run;
  let next = 4;
  const extra = async (run: Promise<void>) => {
    const index = next++;
    await eventually(() => calls.length > index, 'followup');
    await attempt(index);
    calls[index].finish();
    await run;
  };
  await extra(session.orch.review(work.id, session.prefs, 'codex'));
  const review = conv.messages.find(m => m.kind === 'review')!;
  await extra(session.orch.fix(review.id, session.prefs));
  await extra(session.orch.rerun(work.id, session.prefs, false));
  assert.equal(calls.length, 7);
  assert.deepEqual(released, [work.id, work.id]);
  assert.deepEqual(seen, ['@claude first', '@claude first', 'NEW_SOURCE', 'NEW_SOURCE']);
});

test('C09 lookup: the first turn uses a busy reader, then an eligible local reader if needed', async () => {
  let busy = ['codex'];
  const { calls, send, adapters, session } = memberSession('full', false, {
    logs: [], otherChats: async () => [{ ...peer, speakers: [] }],
    readChat: async () => ({ ...exampleChat, speakers: [], busy }),
  });
  Object.assign((session.orch as any).deps, { jobs: async () => ({}) });
  for (const id of ['claude', 'codex']) Object.assign(adapters[id], { recordAnswers: '2.1.354' });
  const work = send('@claude ask');
  await eventually(() => !!calls.length, 'asker');
  for (const [index, expected] of ['codex', 'claude', 'claude'].entries()) {
    if (index === 1) busy = [];
    if (index === 2) busy = ['gemini']; // This adapter cannot read records.
    const results: any[] = [];
    const ack = calls[0].req.memberTool!('ask_member', { question: 'Which?', chat: 2 }, result => !!results.push(result));
    await eventually(() => calls.length === index + 2 || !!results.length, 'reader');
    const reader = calls[index + 1];
    assert.equal(reader?.agent, expected);
    assert.ok(reader.req.record && reader.req.ephemeral && reader.req.autonomy === 'readonly');
    assert.match(reader.req.prompt, /TRANSCRIPT_TOKEN/);
    reader.finish('verified');
    await eventually(() => !!results.length, 'answer');
    ack(true);
    assert.deepEqual(results[0].answer, ['verified']);
    assert.equal(results[0].source.by, expected);
    assert.match(results[0].source.note, /mode: ask/);
    assert.equal(results[0].source.state, index === 0 ? 'busy' : undefined);
  }
  calls[0].finish();
  await work;
});

test('C02 lookup: select speakers, isolate the asker, ignore progress, cap turns and keep same-page tools', async () => {
  const logs: string[] = [];
  const s = memberSession('full', false, {
    logs, otherChats: async () => [peer],
    readChat: async (_, n) => n === 1 ? { status: 'self' } : n === 2 ? exampleChat : { status: 'unreachable' },
  });
  const { calls, conv, adapters, limits, send } = s;
  for (const a of Object.values(adapters)) Object.assign(a, { recordAnswers: '2.1.354' });
  const work = send('@claude ask');
  await eventually(() => !!calls.length, 'asker');
  const ask = (extra: object = {}, caller = 0) => {
    const values: any[] = [];
    const ack = calls[caller].req.memberTool!('ask_member', { question: 'What?', chat: 2, ...extra }, v => !!values.push(v));
    const take = async () => { await eventually(() => !!values.length, 'tool result'); ack(true); return values[0]; };
    return { values, ack, take };
  };
  for (const bad of [{ chat: 1 }, { chat: -1 }, { options: ['a'] }, { multiSelect: true }, { clarifies: 'x' }]) {
    assert.ok((await ask(bad).take()).error);
  }
  assert.ok(!conv.messages[1].questions);
  assert.equal((await ask({ chat: 404 }).take()).reason, 'unreachable');
  const absent = await ask({ member: 'gemini' }).take();
  assert.equal(absent.reason, 'absent');
  assert.deepEqual(absent.others, peer.speakers);
  const reset = Math.floor(Date.now() / 1000) + 2000;
  for (const [i, id] of peer.speakers.entries()) limits[id] = { exhausted: { until: reset + i }, updatedAt: 0 } as AgentLimits;
  assert.equal((await ask().take()).reset, reset);
  const all = conv.messages[1].questions!.at(-1)!.member!;
  assert.equal(all.target, 'claude');
  assert.deepEqual(all.chat!.problem, { why: 'quota', reset });
  assert.equal((await ask({ member: 'claude' }).take()).reset, reset + 1);
  const named = conv.messages[1].questions!.at(-1)!.member!;
  assert.equal(named.target, 'claude');
  assert.deepEqual(named.chat!.problem, { why: 'quota', reset: reset + 1, others: [] });
  for (const id of peer.speakers) delete limits[id];
  Object.assign(adapters.claude, { recordAnswers: '2.1.355' });
  assert.equal((await ask({ member: 'claude' }).take()).reason, 'unverified');
  Object.assign(adapters.claude, { recordAnswers: '2.1.354' });
  assert.equal(calls.length, 1);
  const first = ask({ options: [], allowOther: false, clarifies: '' });
  assert.ok((await ask().take()).error);
  await eventually(() => calls.length === 2, 'separate reader');
  const { agent, req, emit, finish } = calls[1];
  assert.equal(agent, 'codex');
  assert.ok(req.ephemeral && req.record && req.shared?.() && req.autonomy === 'readonly');
  for (const key of ['sessionId', 'inbox', 'askUser', 'memberTool', 'answering', 'native', 'systemPrompt']) assert.ok(!(key in req));
  assert.match(req.prompt, /TRANSCRIPT_TOKEN.*#1 .*What\?/s);
  emit({ kind: 'text', delta: 'progress'.repeat(800) });
  emit({ kind: 'tool', name: 'Read', id: 'r' });
  emit({ kind: 'text', delta: '@gemini answer' });
  finish('wrong fallback');
  const result = await first.take();
  assert.deepEqual(result.answer, ['@gemini answer']);
  assert.equal(result.source.state, 'busy');
  assert.equal(result.source.until, exampleChat.record.until);
  assert.ok(result.source.omitted && result.source.note);
  assert.doesNotMatch(result.source.note, /mode: ask/, 'no handover tool available');
  assert.equal(conv.messages.length, 2);
  assert.ok(!conv.sessions.codex);
  const self = ask({ member: 'claude' });
  await eventually(() => calls.length === 3, 'same agent');
  assert.equal(calls[2].agent, 'claude');
  calls[2].emit({ kind: 'text', delta: 'progress' });
  calls[2].emit({ kind: 'tool', id: 'r', name: 'Read' });
  calls[2].finish('progress');
  assert.equal((await self.take()).reason, 'unanswered');
  const third = ask();
  await eventually(() => calls.length === 4, 'third');
  calls[3].finish('a'.repeat(4100));
  assert.equal((await third.take()).answer[0].length, 4000);
  assert.match((await ask().take()).error, /Three/);
  const here = ask({ chat: null, member: 'codex' });
  await eventually(() => calls.length === 5, 'same chat still wakes');
  assert.ok(calls[4].req.answering);
  const id = conv.messages[1].questions!.at(-1)!.id;
  calls[4].req.memberTool!('reply_member', { question_id: id, answer: 'same' }, () => true)(true);
  assert.deepEqual(await here.take(), { question_id: id, status: 'answered', by: 'codex', answer: ['same'] });
  // A reverse question still frees the first RPC and returns its result with the clarification receipt.
  const original = ask({ chat: null, member: 'codex' });
  const originalId = conv.messages[1].questions!.at(-1)!.id;
  const clarify = ask({ chat: null, member: 'claude', clarifies: originalId }, 4);
  assert.deepEqual(await original.take(), { status: 'pending', question_id: originalId });
  const reverseId = conv.messages[2].questions!.at(-1)!.id;
  const receipt: any[] = [];
  const accepted = calls[0].req.memberTool!('reply_member', { question_id: reverseId, answer: 'scope' }, v => !!receipt.push(v));
  assert.deepEqual((await clarify.take()).answer, ['scope']);
  calls[4].req.memberTool!('reply_member', { question_id: originalId, answer: 'next' }, () => true)(true);
  assert.deepEqual(receipt, [{ accepted: reverseId, result: { question_id: originalId, status: 'answered', by: 'codex', answer: ['next'] } }]);
  accepted(true);
  const forward = ask({ chat: null, member: 'codex' });
  const forwardId = conv.messages[1].questions!.at(-1)!.id;
  const reverse = ask({ chat: null, member: 'claude' }, 4);
  const backId = conv.messages[2].questions!.at(-1)!.id;
  assert.deepEqual(await reverse.take(), { status: 'pending', question_id: backId });
  const held: any[] = [];
  const received = calls[4].req.memberTool!('reply_member', { question_id: forwardId, answer: 'first' }, v => !!held.push(v));
  assert.deepEqual((await forward.take()).answer, ['first']);
  calls[0].req.memberTool!('reply_member', { question_id: backId, answer: 'back' }, () => true)(true);
  assert.deepEqual(held[0].result.answer, ['back']);
  received(true);
  calls[4].finish();
  calls[0].finish();
  await work;
  const next = send('@claude again');
  await eventually(() => calls.length === 6, 'next turn');
  const fresh = ask({}, 5);
  await eventually(() => calls.length === 7, 'reset count');
  calls[6].finish('', 'TRANSCRIPT_TOKEN');
  assert.equal((await fresh.take()).reason, 'failed');
  const cancelled = ask({}, 5);
  await eventually(() => calls.length === 8, 'cancel reader');
  s.session.orch.members.answer(conv.messages.at(-1)!.questions!.at(-1)!.id, { cancel: true });
  assert.equal((await cancelled.take()).status, 'cancelled');
  const spent = ask({}, 5);
  await eventually(() => calls.length === 9, 'reader hits quota');
  calls[8].finish('', 'RESOURCE_EXHAUSTED: quota exceeded TRANSCRIPT_TOKEN');
  assert.equal((await spent.take()).reason, 'quota');
  const records = logs.filter(l => l.startsWith('{"number":'));
  assert.equal(records.length, 6);
  for (const line of records) assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ['agent', 'chars', 'exit', 'number', 'seconds']);
  calls[5].finish();
  await next;
  assert.doesNotMatch(JSON.stringify([logs, conv]), /TRANSCRIPT_TOKEN/);
});

test('C02 lookup: running out mid-answer keeps a named peer distinct from the whole chat', async () => {
  const s = memberSession('full', false, { logs: [], otherChats: async () => [peer], readChat: async () => exampleChat });
  const { adapters, calls, conv, limits } = s;
  for (const a of Object.values(adapters)) Object.assign(a, { recordAnswers: '2.1.354' });
  const work = s.send('@claude ask');
  await eventually(() => calls.length === 1, 'asker');
  limits.codex = { exhausted: { until: Math.floor(Date.now() / 1000) + 2000 }, updatedAt: 0 } as AgentLimits;
  const replies: unknown[] = [];
  const ack = calls[0].req.memberTool!('ask_member', { question: 'What?', chat: 2, member: 'claude' }, v => !!replies.push(v));
  await eventually(() => calls.length === 2, 'named reader');
  assert.equal(calls[1].agent, 'claude');
  calls[1].finish('', 'RESOURCE_EXHAUSTED: quota exceeded');
  await eventually(() => replies.length === 1, 'quota response');
  ack(true);
  calls[0].finish();
  await work;
  const member = conv.messages[1].questions![0].member!;
  assert.equal(member.target, 'claude');
  assert.equal(member.chat!.problem!.why, 'quota');
  assert.deepEqual(member.chat!.problem!.others, []);
});

test('C02 lookup: first settlement wins even before the RPC acknowledgement', async ctx => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['proxy', 'cancel', 'stop', 'single', 'abandon', 'timeout', 'success']) {
    let starts = 0, aborts = 0;
    let finish!: (result: { answer: string }) => void;
    const registry = new MemberQuestions({
      cut() {}, changed() {}, wake: () => false, unavailable: () => undefined,
      across: { available: () => ['a'], read: async () => exampleChat, blocked: () => undefined, answer: async (_, __, ___, ____, signal) => {
        starts++;
        signal.addEventListener('abort', () => aborts++);
        return new Promise(resolve => { finish = resolve; });
      } },
    });
    const owner: ChatMessage = { id: 'a', agent: 'a', role: 'agent', status: 'streaming', parts: [], createdAt: 0 };
    const stop = new AbortController();
    const asker = registry.open('a', owner, {}, stop.signal);
    const got: any[] = [];
    const ack = asker.tool('ask_member', { chat: 2, question: 'Q' }, v => !!got.push(v));
    await Promise.resolve();
    const card = owner.questions![0];
    assert.equal(starts, 1);
    if (mode === 'stop') registry.stop();
    else if (mode === 'single') stop.abort();
    else if (mode === 'abandon') ack(false);
    else if (mode === 'proxy') registry.answer(card.id, { answers: { 0: { options: [], text: 'user' } } });
    else if (mode === 'cancel') registry.answer(card.id, { cancel: true });
    else if (mode === 'timeout') ctx.mock.timers.tick(600000);
    else {
      finish({ answer: 'yes' });
      await new Promise(resolve => setImmediate(resolve));
      registry.answer(card.id, { cancel: true });
    }
    assert.equal(aborts, 1, mode);
    assert.equal(got.length, ['stop', 'single', 'abandon'].includes(mode) ? 0 : 1);
    ack(true);
    if (mode === 'proxy') assert.equal(got[0].by, 'user');
    if (mode === 'cancel') assert.equal(card.status, 'cancelled');
    if (mode === 'success') assert.equal(got[0].answer[0], 'yes');
    if (mode === 'timeout') assert.equal(JSON.parse(JSON.stringify(card)).member.chat.problem.why, 'timeout');
    const before = JSON.stringify([card, got]);
    asker.close();
    registry.open('a', { ...owner, questions: undefined }, { write: async () => assert.fail('late delivery') });
    finish({ answer: 'late' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(JSON.stringify([card, got]), before);
  }
});

// Capture what crosses the OS pipe, including preflight bytes, not just the adapter's intent.
function recordFixture(mode: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'harness-record-'));
  const path = join(cwd, 'cli');
  writeFileSync(path, '#!/usr/bin/env node\nconst mode = ' + JSON.stringify(mode) + ';\n' + String.raw`
const fs = require('node:fs'), args = process.argv.slice(2);
const log = value => fs.appendFileSync(require('node:path').join(__dirname, 'capture'), JSON.stringify(value) + '\n');
const out = value => console.log(JSON.stringify(value));
log({ args, permissions: process.env.OPENCODE_CONFIG_CONTENT });
if (args.includes('mcp')) {
  if (mode === 'list-failure') { process.exitCode = 1; return; }
  return out([{ name: 'outside' }]);
}
const failure = { offline: 'Cannot connect', login: 'Login required', quota: 'RESOURCE_EXHAUSTED: quota exceeded' }[mode];
if (args[0] === 'debug') return out([{ id: 'reader' }]);
const { join } = require('node:path');
const home = require('node:os').homedir();
const dbPath = id => join(home, '.gemini', 'antigravity-cli', 'conversations', id + '.db');
// A busy record survives a successful clean until reopened with no input.
if (home.includes('harness-home-')) {
  if (args[0] === '--conversation') fs.writeFileSync(dbPath(args[1]), 'idle');
  if (args[0] === 'conversations') {
    const db = dbPath(args[3]);
    if (fs.readFileSync(db, 'utf8') === 'idle') fs.unlinkSync(db);
  }
}
if (['conversations', 'session'].includes(args[0])) return;
const server = args.includes('app-server');
const claude = args.includes('-p');
let started = false;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  log({ line });
  if (claude) {
    if (started) {
      out({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.25 } });
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });
      return out({ type: 'result', subtype: 'success', result: 'ok' });
    }
    started = true;
    if (mode === 'silent') return;
    const tools = ['Read', 'Grep', 'Glob', 'EndConversation'];
    if (mode === 'extra') tools.push('Bash');
    out({ type: 'system', subtype: 'init', plugins: [{ path: 'builtin' }], tools, skills: [], mcp_servers: mode === 'missing' ? undefined : [] });
    if (failure) return out({ type: 'result', subtype: 'success', is_error: true, result: failure });
    out({ type: 'result', subtype: 'success', result: 'ready' });
  } else if (server) {
    const m = JSON.parse(line);
    if (m.id == null || mode === 'silent') return;
    if (m.method === 'thread/start' && failure) return out({ id: m.id, error: { message: failure } });
    const result = {
      initialize: {}, 'config/read': { config: { mcp_servers: { outside: { enabled: false } } } },
      'thread/start': { thread: { id: 'new', ephemeral: true }, sandbox: { type: 'readOnly', networkAccess: mode === 'network' }, approvalPolicy: 'never' },
      'mcpServerStatus/list': { data: [{ tools: mode === 'extra' ? { write: {} } : {}, resources: mode === 'missing' ? undefined : [], resourceTemplates: [] }] },
      'turn/start': { turn: { id: 'turn' } }
    }[m.method];
    out({ id: m.id, result });
    if (m.method === 'turn/start') {
      out({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300 } } } });
      out({ method: 'item/completed', params: { threadId: 'new', item: { type: 'agentMessage', text: 'ok' } } });
      out({ method: 'turn/completed', params: { threadId: 'new', turn: { status: 'completed' } } });
    }
  } else if (args.includes('--no-server')) {
    const id = require('node:crypto').randomUUID();
    const brain = join(home, '.gemini', 'antigravity-cli', 'brain', id);
    if (!brain.includes('harness-home-')) return;
    fs.mkdirSync(brain, { recursive: true });
    fs.writeFileSync(join(brain, 'turn'), line);
    const db = dbPath(id);
    fs.mkdirSync(require('node:path').dirname(db), { recursive: true });
    fs.writeFileSync(db, mode === 'crash' ? 'busy' : 'idle');
    log({ id, brain, db });
    out({ event: 'init', conversation_id: id });
    if (mode === 'crash') { process.exitCode = 17; return; }
    out({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'wait' } });
    out({ event: 'step_update', step_update: { step_type: 'subagent' } });
    out({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'ok' } });
    out({ event: 'result', result: { status: 'SUCCESS' } });
  } else {
    out({ type: 'text', sessionID: 'ses_fresh', part: { text: 'ok' } });
  }
});
`);
  chmodSync(path, 0o755);
  if (process.platform === 'win32') writeFileSync(path + '.cmd', '@node "%~dp0\\cli" %*\r\n');
  const capture = () => readFileSync(join(cwd, 'capture'), 'utf8');
  const req: RunRequest = { cwd, record: true, autonomy: 'readonly', ephemeral: true, shared: () => true,
    prompt: 'QUESTION_TOKEN TRANSCRIPT_TOKEN' };
  return { cwd, path, capture, req };
}

test('C02 adapter gates: distinguish policy failures from outages before sending either token', { timeout: 110000 }, async () => {
  for (const Provider of [ClaudeAdapter, CodexAdapter]) {
    const codex = Provider === CodexAdapter ? ['network', 'list-failure'] : [];
    for (const mode of ['extra', 'missing', 'offline', 'login', 'quota', ...codex, 'ok', 'silent']) {
      const f = recordFixture(mode);
      const logged: string[] = [];
      const adapter = new Provider(() => f.path, { info: m => logged.push(m), error: m => logged.push(m) });
      const events: AgentEvent[] = [];
      const tracked: number[] = [];
      const start = performance.now();
      const out = await withProcessTracking(c => tracked.push(c.pid!), () =>
        adapter.run(f.req, e => events.push(e), AbortSignal.timeout(42000)));
      assert.ok(tracked.length);
      assert.equal(out.ok, mode === 'ok', adapter.id + mode);
      assert.equal(!!out.unverified, ['extra', 'missing', 'network'].includes(mode), adapter.id + ' ' + mode);
      assert.equal(!!quotaError(out.error), mode === 'quota');
      // Let the gate time itself out. Stopping it from the caller exercises a different path.
      assert.ok(!out.stopped);
      if (mode === 'silent') assert.ok(performance.now() - start >= 29500);
      const bytes = f.capture();
      assert.doesNotMatch(logged.join(''), /_TOKEN/);
      for (const token of ['QUESTION_TOKEN', 'TRANSCRIPT_TOKEN']) assert.equal(bytes.split(token).length - 1, out.ok ? 1 : 0);
      assert.equal(streamedText(events), out.ok ? 'ok' : '');
      if (out.ok) assert.equal(events.find(e => e.kind === 'limits')?.limits.fiveHour?.usedPercent, 25);
      if (adapter.id === 'claude') {
        assert.match(bytes, /--restricted.*--no-session-persistence.*--strict-mcp-config/);
        assert.match(bytes, /word ready/);
      } else {
        if (mode === 'list-failure') assert.doesNotMatch(bytes, /app-server/);
        else {
          assert.match(bytes, /mcp_servers.outside.enabled=false/);
          assert.match(bytes, /initialize/);
          if (['ok', 'extra', 'missing'].includes(mode)) assert.match(bytes, /mcpServerStatus/);
        }
      }
    }
  }
});

test('C02 adapters: Gemini reopens an interrupted record with EOF before cleaning it', async () => {
  assert.match(homedir(), /harness-home-/);
  const f = recordFixture('crash');
  const gem = new GeminiAdapter(() => f.path);
  const result = await gem.run(f.req, () => {}, AbortSignal.timeout(5000));
  assert.ok(!result.ok && !result.stopped);
  assert.equal(result.recordExit, 17);
  const runs = f.capture().trim().split('\n').map(line => JSON.parse(line));
  const { brain, db, id } = runs.find(x => x.brain);
  assert.equal(existsSync(db), false);
  assert.equal(existsSync(brain), false);
  const commands = runs.filter(x => x.args).map(x => x.args);
  assert.equal(commands.length, 3);
  assert.deepEqual(commands[1].slice(0, 2), ['--conversation', id]);
  assert.deepEqual(commands[2], ['conversations', 'clean', '--yes', id]);
  assert.equal(runs.filter(x => x.line !== undefined).length, 1, 'never replay the record when reopening');
});

test('C02 adapters: Gemini cuts child progress, OpenCode opt-in and private folder rules apply per member', async () => {
  const f = recordFixture('ok');
  assert.match(homedir(), /harness-home-/);
  const gem = new GeminiAdapter(() => f.path);
  const events: AgentEvent[] = [];
  const ok = await gem.run(f.req, e => events.push(e), AbortSignal.timeout(5000));
  assert.ok(ok.ok);
  assert.deepEqual(events.map(e => e.kind), ['text', 'tool', 'text']);
  assert.match(f.capture(), /--no-server.*--input-format.*--settings/);
  assert.doesNotMatch(f.capture(), /--add-dir|"-p"|"--conversation"/);
  assert.match(f.capture(), /"conversations","clean","--yes","[0-9a-f-]{36}"/);
  const home = mkdtempSync(join(tmpdir(), 'harness-record-home-'));
  const settings = { home, path: f.path, privateFiles: ['hidden'], cliAgents: { readonly: 'reader' } };
  const off = new OpenCodeAdapter('off', () => settings);
  const on = new OpenCodeAdapter('on', () => ({ ...settings, recordAnswers: true }));
  assert.ok(on.recordAnswers && !off.recordAnswers);
  const disabled = await off.run(f.req, () => {}, AbortSignal.timeout(5000));
  assert.ok(disabled.unverified);
  for (const joined of [true, false]) {
    const active = await on.run({ ...f.req, shared: () => joined }, () => {}, AbortSignal.timeout(5000));
    assert.ok(active.ok);
  }
  const runs = f.capture().trim().split('\n').map(line => JSON.parse(line));
  const { brain, db } = runs.find(x => x.brain);
  assert.equal(existsSync(db), false);
  assert.equal(existsSync(brain), false);
  for (const r of runs.filter(x => x.args?.[0] === 'run')) {
    assert.ok(r.args.includes('--archived') && !r.args.includes('--session'));
    const config = JSON.parse(r.permissions);
    assert.deepEqual(config.permissions, config.agents.reader.permissions);
    assert.doesNotMatch(r.permissions, /external_directory/);
    assert.match(r.permissions, /hidden/);
  }
  assert.equal(runs.filter(x => x.args?.join(' ') === 'session delete ses_fresh --standalone').length, 2);
});

test('hand-over: all four tool bridges follow the turn list, including delivery-only members', async () => {
  const { handTools } = await import('../core/jobs');
  for (const names of [handTools(false, true), handTools(true, true, false), handTools(true, true)]) {
    const stub: import('../core/types').MemberTool = () => () => {};
    const claude = new ClaudeQuestions(() => assert.fail('unexpected question'), stub, names);
    const codex = new CodexQuestions(names);
    const gemini = new GeminiMembers(stub, undefined, names);
    const oc = new OpenCodeMembers(stub, 'test', names);
    try {
      const args: string[] = [];
      claude.configure(args, true);
      const allowed = Object.values(await codex.config(true))[0] as { enabled_tools: string[] };
      assert.deepEqual(allowed.enabled_tools, ['ask_user', ...names]);
      const { url } = await gemini.open() as { url: string };
      const list = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
      const { result } = await list.json() as { result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] } };
      assert.deepEqual(result.tools.map(t => t.name), [...names, 'wait_member']);
      for (const name of ['hand_over', 'report_back'] as const) {
        const yes = names.includes(name);
        assert.equal(args.some(a => a.endsWith('__' + name) && claude.isQuestionTool(a)), yes);
        assert.equal(oc.names.some(a => a.endsWith('_' + name)), yes);
        assert.equal(result.tools.find(t => t.name === name)?.annotations.readOnlyHint, yes ? false : undefined);
      }
    } finally {
      gemini.close();
      codex.close();
      claude.close();
      oc.close();
    }
  }
});

test('hand-over: every role has a budget and every stop is terminal', async () => {
  const { step, isJob, jobView, tabJobs, clean, handRequest, quotaHold, wakeQuota, failedBy, delivery, handTools, assignee } = await import('../core/jobs');
  const sent: import('../core/types').Job = {
    v: 1, id: 'j', rev: 1, at: 1, since: 1, kind: 'work', quote: 'handover', task: 'work',
    from: { chat: 'a', number: 1, name: 'a', member: 'claude', message: 'u', reply: 'r', window: 'a' },
    to: { chat: 'b', number: 2, name: 'b' }, turns: {}, fails: [], wake: 'go', state: 'sent',
    count: { runs: 0, proposals: 0, replies: 0, questions: 0, judges: 0, probes: 0, nudges: 0 },
  };
  const turn = { who: 'codex', at: 1, message: 'm', role: 'do' as const, window: 'b' };
  const begin = { type: 'begin' as const, turn };
  const receive = { type: 'receive' as const, host: 'b' };
  const queued = step(sent, receive)!;
  const running = step(queued, begin)!;
  const done = { type: 'return' as const, report: { status: 'done' as const, text: 'done', files: [], at: 2 } };
  const returned = step(running, done)!;
  const ready = step(returned, { type: 'finish' })!;
  const last = step(ready, { type: 'begin', turn: { ...turn, window: 'a', role: 'last' } })!;
  const closed = step(last, { type: 'last', ok: true })!;
  const agreement = { ...queued, kind: 'settle' as const, report: { ...done.report, status: 'agree' as const } };
  const pending = { ...running, state: 'returned' as const, turns: {}, ask: { id: 'q', text: 'What?', at: 1, tries: 1, answer: 'A' } };
  assert.equal(jobView(pending, 'from').state, 'asks');
  assert.equal(jobView({ ...agreement, state: 'closed', end: 'failed' }, 'from').state, 'gaveup');
  assert.equal(jobView({ ...agreement, state: 'judging' }, 'from').state, 'agreed');
  assert.equal(jobView({ ...pending, state: 'queued' }, 'from').state, 'asks');
  const partial = jobView({ ...closed, kind: 'settle', settled: 'agreed', end: 'failed', by: 'from',
    own: { state: 'failed', task: 'first', runs: 3 } }, 'from');
  assert.equal(partial.state, 'gaveup', 'the source took over the other share but failed its own');
  assert.equal(partial.side, 'here');
  assert.equal(closed.end, 'done');
  assert.equal(queued.host, 'b');
  assert.equal(running.count.runs, 1);
  assert.equal(ready.state, 'ready');
  const unwatched = step(running, { type: 'unwatch' })!;
  assert.equal(jobView(unwatched, 'to').unwatched, true);
  assert.equal(jobView(unwatched, 'from').unwatched, undefined);
  assert.equal(jobView(running, 'to').unwatched, undefined);
  assert.equal(jobView(queued, 'from').who, undefined);
  assert.equal(jobView(running, 'from').who, 'codex');
  const of = { message: 'bound', at: 1, who: 'codex', text: 'a'.repeat(300) + 'b' };
  assert.equal(jobView({ ...queued, kind: 'result', task: '', of }, 'from').of, 'a'.repeat(300));
  assert.equal(jobView(closed, 'from').state, 'done');
  const failed = jobView({ ...closed, end: 'failed', report: undefined, fails: [
    { who: 'codex', side: 'to', why: 'gone', files: [], at: 2 },
    { who: 'claude', side: 'from', why: 'exit', files: [], at: 3, text: '  ' },
  ] }, 'from');
  assert.deepEqual(failed.fails?.map(f => [f.who, f.here, f.why, f.text]),
    [['codex', undefined, 'gone', undefined], ['claude', true, 'exit', undefined]]);
  assert.deepEqual(jobView(sent, 'from').actions, ['withdraw']);
  assert.deepEqual(jobView(running, 'from', { needsUser: true }).actions, ['open','stop']);
  assert.equal(jobView(running, 'from', { before: 'claude' }).state, 'switched');
  assert.equal(jobView({ ...queued, hold: 'user' }, 'from').state, 'yourturn');
  assert.equal(jobView({ ...queued, hold: 'team' }, 'from').state, 'team');
  assert.equal(jobView({ ...queued, hold: 'queue' }, 'from').state, 'behind');
  assert.equal(jobView({ ...running, quiet: true }, 'from').state, 'quiet');
  const fresh = newConversation();
  const marks = newConversation();
  const incoming = { number: 1, name: 'a', kind: 'work' as const, what: 'job' as const, task: 'work' };
  marks.messages.push({ id: 'old', role: 'user', status: 'done', parts: [], createdAt: 1,
    job: { ...incoming, id: 'old', view: { state: 'gaveup', at: 2, actions: [] } } });
  assert.equal(tabJobs([], marks, false).word, 'error');
  marks.messages.push({ id: 'next', role: 'user', status: 'done', parts: [], createdAt: 3, job: { ...incoming, id: running.id } });
  assert.equal(tabJobs([{ job: running, side: 'to' }], marks, true).word, undefined);
  assert.deepEqual(tabJobs([{ job: running, side: 'from' }], fresh, false), { with: [2], icon: 'pending' });
  // Its run failed there, but the sender has taken over or it waits for quota. Work of its own since then shows as usual.
  const broken = { ...running, turns: {}, fails: [failedBy(running, 'exit')] };
  const tab = { id: 'run', role: 'agent' as const, agent: 'codex', status: 'error' as const, parts: [], createdAt: 4, jobRun: { id: running.id, role: 'do' as const } };
  for (const j of [{ ...broken, state: 'taking' as const }, { ...broken, state: 'queued' as const, hold: 'quota' as const }]) {
    assert.deepEqual(tabJobs([{ job: j, side: 'to' }], { messages: [tab] }, false), { with: [], icon: 'stopped' });
    assert.deepEqual(tabJobs([{ job: j, side: 'to' }], { messages: [tab, { ...tab, id: 'own', jobRun: undefined }] }, false), { with: [] });
  }
  // The same while it is judged, and once it is done here: live, as stored, and opened again without the job file.
  const words = { running: 'R', waiting: 'W', done: 'D', stopped: 'S', error: 'E', interrupted: 'I' };
  const taken = { ...broken, state: 'closed' as const, end: 'done' as const, by: 'from' as const, ended: 9, report: done.report };
  for (const [live, view] of [[{ ...broken, state: 'judging' as const }], [taken], [undefined, jobView(taken, 'to')]] as const) {
    const jobs = live ? [{ job: live, side: 'to' as const }] : [];
    const received = { id: 'in', role: 'user' as const, status: 'done' as const, parts: [], createdAt: 3, job: { ...incoming, id: running.id, view } };
    const asked = { ...received, id: 'ask', createdAt: 5, job: undefined };
    for (const [messages, icon] of [[[received, tab], 'stopped'], [[received, tab, asked, { ...tab, id: 'own', createdAt: 6, jobRun: undefined }], 'error']] as const) {
      const conv = { ...fresh, messages: [...messages] }, state = tabJobs(jobs, conv, false);
      assert.equal(/ · E$/.test(tabTitle(conv, { number: 1, untitled: 'Chat', running: false, words, jobs: state })), icon === 'error');
      assert.match(tabIcon(tabStatus(conv, false), 1, state).dark, new RegExp(`id="${icon}"`));
    }
  }
  {
    // How it was settled is the news while the first attempt runs. After that the card goes by what happens, as with any job.
    const agreed = { ...sent, kind: 'settle' as const, settled: 'agreed' as const, finalTask: 'work' };
    const go = (j: import('../core/types').Job, ...events: import('../core/jobs').JobEvent[]) => events.reduce((x, e) => step(x, e)!, j);
    const judge = { type: 'begin' as const, turn: { ...turn, who: 'claude', window: 'a', role: 'judge' as const } };
    const once = go(agreed, receive, begin), lost = go(once, { type: 'return', fail: failedBy(once, 'exit') }), judging = go(lost, judge);
    const resent = go(judging, { type: 'decision', ok: true, task: 'again' }), twice = go(resent, receive, begin), won = go(twice, done, { type: 'finish' });
    const seen = (j: import('../core/types').Job) => { const v = jobView(j, 'from'); return [v.state, v.run, jobView(j, 'to').state]; };
    assert.deepEqual([agreed, go(agreed, receive), once, lost, judging, resent, go(resent, receive), twice, { ...twice, quiet: true as const }, won].map(seen), [
      ['settled', 0, 'settled'], ['settled', 0, 'settled'], ['settled', 1, 'settled'], ['failed', 1, 'failed'], ['failed', 1, 'failed'], ['sent', 1, 'sent'],
      ['queued', 1, 'queued'], ['again', 2, 'again'], ['quiet', 2, 'quiet'], ['done', 2, 'done']]);
    assert.deepEqual([jobView(judging, 'from').who, jobView(judging, 'from').here, jobView(twice, 'from').settled], ['codex', 'claude', 'agreed']);
    const answeredOnce = { ...once, turns: {}, state: 'queued' as const, ask: { id: 'q', text: 'What?', at: 1, tries: 1, answer: 'A' } };
    assert.deepEqual(seen(go(answeredOnce, { type: 'begin', turn: { ...turn, role: 'on' } })), ['settled', 1, 'settled'], 'an answer starts no other attempt');
    const waits = { ...go(once, done), own: { task: 'mine', state: 'waiting' as const, runs: 0 } };
    assert.deepEqual(seen(waits), ['settled', 1, 'done'], 'delivered, while the sender is still at its own share');
    // No button that the job would refuse: what was settled isn't taken back, and the sender's own share can't be left waiting.
    assert.deepEqual(jobView({ ...agreed, fails: [{ side: 'to', who: 'codex', why: 'quota', idle: true, files: [], at: 1 }] }, 'from').actions, ['stop']);
    assert.deepEqual(jobView(twice, 'from').actions, ['stop', 'unwatch']);
    assert.deepEqual(jobView({ ...twice, own: { task: 'mine', state: 'running', runs: 1 }, turns: { ...twice.turns, from: { ...judge.turn, role: 'mine' } } }, 'from').actions, ['stop']);
    // Out of quota before anybody began: nobody in particular, unless the user named one.
    const dry = { ...queued, state: 'returned' as const, fails: [{ side: 'to' as const, who: 'codex', why: 'quota' as const, idle: true as const, files: [], at: 2 }] };
    const whose = (j: import('../core/types').Job) => { const v = jobView(go(j, judge), 'from'); return [v.state, v.who, v.here]; };
    assert.deepEqual(whose(dry), ['failed', undefined, 'claude']);
    assert.deepEqual(whose({ ...dry, count: { ...dry.count, runs: 1 }, to: { ...dry.to, member: 'codex' } }), ['failed', undefined, 'claude']);
    assert.deepEqual(whose({ ...dry, to: { ...dry.to, member: 'codex', named: true } }), ['failed', 'codex', 'claude']);
  }
  for (const [before, stage] of [[sent, 'queued'], [queued, 'queued'], [running, 'half'],
    [returned, 'done'], [ready, 'done'], [last, 'here']] as const) {
    const paused = step(before, { type: 'restart' })!;
    assert.ok(isJob(paused));
    assert.equal(jobView(paused, 'from').state, 'paused');
    assert.equal(jobView(paused, 'from').stage, stage);
    assert.deepEqual(jobView(paused, 'from').actions, []);
    assert.equal(step(paused, begin), undefined);
    const next = step(paused, { type: 'resume', window: 'new' })!;
    assert.equal(next.count.runs, before.count.runs);
    assert.equal(next.last?.runs, before.last?.runs);
    assert.equal(next.report, before.report);
    assert.equal(next.state, stage === 'queued' || stage === 'half' ? 'sent' : before.state);
    assert.equal(step(next, { type: 'resume', window: 'new' }), undefined);
    const terminal = step(paused, { type: 'stop', by: 'card' })!;
    assert.equal(terminal.end, 'stopped');
    assert.equal(step(terminal, { type: 'resume', window: 'new' }), undefined);
  }
  const atLimit = step({ ...running, once: true }, { type: 'restart' })!;
  assert.equal(step(atLimit, { type: 'resume', window: 'new' })?.state, 'returned');
  const draft = { ...sent, state: 'draft' as const };
  assert.equal(step(draft, { type: 'restart' }), undefined);
  assert.equal(step(draft, { type: 'resume', window: 'new' }), undefined);
  assert.equal(step(draft, receive), undefined);
  assert.equal(step(draft, { type: 'decline' })?.end, 'declined');
  assert.equal(step(draft, { type: 'send', window: 'a' })?.state, 'sent');
  const waiting = tabJobs([{ job: running, side: 'from' }], fresh, false);
  const label = { number: 1, untitled: 'Chat', running: false,
    words: { running: 'R', waiting: 'W', done: 'D', stopped: 'S', error: 'E', interrupted: 'I' } };
  assert.match(tabIcon('done', 1, waiting).dark, /id="pending"/);
  assert.match(tabTitle(fresh, { ...label, jobs: waiting }), / ⇄ #2$/);
  assert.deepEqual(tabIcon('done', 1, tabJobs([], fresh, false)), tabIcon('done', 1));
  assert.equal(tabTitle(fresh, { ...label, jobs: tabJobs([], fresh, false) }), tabTitle(fresh, label));
  fresh.messages.push({ id: 'r', createdAt: 1, role: 'agent', agent: 'claude', status: 'streaming', parts: [],
    questions: [{ id: 'q', member: { target: 'codex', chat: { number: 4 } }, status: 'waiting', questions: [] }],
    questionCuts: ['q','j'].map((card, order) => ({ card, order, at: 1, after: 'r', steers: 0 })) });
  const both = tabJobs([{ job: running, side: 'from' }], fresh, true);
  assert.deepEqual(both.with, [4, 2]);
  assert.match(tabTitle(fresh, { ...label, running: true, jobs: both }), / ⇄ #4…$/);
  for (const j of [sent, queued, running, returned, ready, last, closed]) {
    assert.ok(isJob({ ...j, future: true }));
    assert.equal(!!step(j, receive), j === sent);
    assert.equal(!!step(j, done), j === running);
    assert.equal(!!step(j, { type: 'finish' }), j === returned);
    assert.equal(!!step(j, { type: 'last', ok: true }), j === last);
    assert.equal(!!step(j, { type: 'withdraw' }), j === queued || j === sent);
    assert.equal(!!step(j, { type: 'mute' }), j === queued || j === sent);
    assert.equal(!!step(j, { type: 'stop', by: 'there' }), [sent, queued, running, returned].includes(j));
    for (const role of ['do','on','talk','nudge','his','judge','weigh','answer','read','take','mine','last'] as const) {
      for (const window of ['a','b']) {
        const got = step(j, { type: 'begin', turn: { ...turn, role, window } });
        assert.equal(!!got, (j === queued && window === 'b' && role === 'do') || (j === ready && window === 'a' && role === 'last'));
      }
    }
  }
  for (const bad of [null, {}, { ...sent, v: 2 }, { ...closed, end: undefined }, { ...running, turns: {} },
    { ...sent, from: {} }, { ...sent, count: {} }, { ...sent, state: 'future' }]) assert.ok(!isJob(bad));
  assert.ok(!step({ ...queued, hold: 'team' }, begin));
  assert.ok(!step({ ...queued, once: true, count: running.count }, begin));
  assert.ok(!step({ ...queued, count: { ...running.count, runs: 3 } }, begin));
  assert.equal(step({ ...queued, count: { ...running.count, questions: 2, replies: 2, nudges: 1, runs: 2 } }, begin)?.count.runs, 3);
  assert.ok(!step({ ...queued, to: { ...queued.to, member: 'claude', named: true } }, begin));
  assert.equal(step(queued, { type: 'take' })?.end, 'taken');
  const mute = step(sent, { type: 'mute' })!;
  assert.equal(jobView(mute, 'from').state, 'mute');
  assert.ok(!step(mute, receive));
  assert.equal(step({ ...sent, from: { ...sent.from, readonly: true } }, { type: 'mute' })?.state, 'ready');
  const lost = { ...queued, lostAt: 100 };
  assert.ok(!step(lost, { type: 'reselect' }, 20099));
  assert.equal(step(lost, { type: 'reselect' }, 20100)?.state, 'sent');
  const judge = { ...turn, window: 'a', role: 'judge' as const };
  const fail = { side: 'to' as const, who: 'codex', why: 'exit' as const, at: 1, files: [] };
  assert.equal(failedBy(running, 'his').idle, true);
  assert.ok(handRequest({ chat: 2, mode: 'stop' }));
  const direct = { chat: 2, mode: 'ask', task: 'Why?', member: 'codex' };
  assert.ok(handRequest(direct));
  for (const bad of [{ chat: undefined }, { task: ' ' }, { when: 'later' }, { take: true }, { start: true }, { fresh: true }])
    assert.ok(!handRequest({ ...direct, ...bad }));
  for (const invalid of [{}, { chat: 0 }, { chat: 2, task: 'switch' }, { chat: 2, take: true }])
    assert.ok(!handRequest({ ...invalid, mode: 'stop' }));
  assert.ok(handRequest({ task: 'final order', theirs: false }));
  assert.ok(!handRequest({ task: 'final order', theirs: 'false' }));
  const proposal = step({ ...queued, kind: 'settle', count: { ...queued.count, proposals: 1 } },
    { type: 'begin', turn: { ...turn, role: 'talk' } })!;
  const remind = { type: 'begin' as const, turn: { ...turn, role: 'nudge' as const } };
  const weigh = { type: 'begin' as const, turn: { ...judge, role: 'weigh' as const } };
  const unanswered = step(proposal, { type: 'return', fail })!;
  assert.ok(unanswered.nudge && !step(unanswered, weigh));
  const held = quotaHold(unanswered, 'to', 100, undefined, 1);
  assert.equal(wakeQuota(held, 99), undefined);
  const reminded = step(wakeQuota(held, 100)!, remind)!;
  assert.equal(reminded.count.nudges, 1);
  assert.equal(reminded.count.runs, 0);
  const reopen = (job: typeof sent) => step(step(job, { type: 'restart' })!, { type: 'resume', window: 'a' })!;
  assert.ok(step(step(reopen(proposal), receive)!, remind));
  assert.equal(step(reopen(reminded), remind), undefined);
  const deciding = step(reopen(reminded), weigh)!;
  assert.equal(step(deciding, { type: 'plan', task: 'decide' })?.settled, 'ours');
  const failure = step(running, { type: 'return', fail })!;
  const judging = step(failure, { type: 'begin', turn: judge })!;
  assert.ok(!step(failure, { type: 'finish' }));
  const ignoredDuringReview = step(judging, { type: 'unwatch' })!;
  assert.equal(ignoredDuringReview.turns.from?.role, 'judge');
  assert.equal(step(ignoredDuringReview, { type: 'decision', ok: true, task: 'late' })?.end, 'failed');
  assert.equal(step(ignoredDuringReview, { type: 'decision', ok: false })?.end, 'failed');
  const emptyJudge = step(judging, { type: 'unsent', side: 'from' })!;
  assert.equal(emptyJudge.count.judges, 0);
  assert.equal(emptyJudge.count.runs, 1);
  const missed = step(running, { type: 'return', fail: { ...fail, why: 'silent' }, nudge: true })!;
  const nudge = step(missed, { type: 'begin', turn: { ...turn, role: 'nudge' } })!;
  const unsentNudge = step(nudge, { type: 'unsent', side: 'to' })!;
  assert.ok(unsentNudge.nudge && !unsentNudge.count.nudges);
  assert.equal(unsentNudge.count.runs, 1);
  const took = step(step(judging, { type: 'decision', ok: true, take: true })!, { type: 'begin', turn: { ...judge, role: 'take' } })!;
  const refund = step(took, { type: 'unsent', side: 'from' })!;
  assert.equal(refund.count.runs, 1);
  assert.equal(step(refund, { type: 'begin', turn: { ...judge, role: 'take' } })?.count.runs, 2);
  assert.ok(!step(refund, { type: 'begin', turn: judge }));
  assert.ok(!step(step(judging, { type: 'stop', by: 'card' })!, { type: 'decision', ok: true, task: 'retry' }));
  const retry = step(judging, { type: 'decision', ok: false })!;
  const second = step(retry, { type: 'begin', turn: judge })!;
  assert.equal(step(second, { type: 'decision', ok: false })?.state, 'ready');
  assert.ok(!step({ ...retry, count: { ...retry.count, judges: 2 } }, { type: 'begin', turn: judge }));
  assert.equal(step({ ...last, once: true }, { type: 'last', ok: false })?.end, 'done');
  const stopped = step(running, { type: 'stop', by: 'tab' })!;
  assert.equal(step(stopped, done), undefined);
  assert.equal(jobView(stopped, 'to').state, 'stopping');
  assert.equal(jobView({ ...stopped, stop: { ...stopped.stop!, tries: 5 } }, 'from').state, 'nostop');
  const seen = step(stopped, { type: 'seen', side: 'to' })!;
  assert.equal(step(seen, { type: 'seen', side: 'to' }), undefined);
  assert.equal(step(seen, { type: 'exit', side: 'to' })?.end, 'stopped');
  const ignored = step(running, { type: 'unwatch' })!;
  for (const wake of ['tell', 'none'] as const) {
    const r = step({ ...ignored, wake }, done)!;
    assert.equal(step(r, { type: 'finish' })?.end, 'done');
    const missed = { ...r, report: undefined };
    assert.equal(step({ ...missed, once: true }, { type: 'finish' })?.state, wake === 'none' ? 'closed' : 'ready');
    assert.equal(!!step(missed, { type: 'begin', turn: judge }), wake === 'tell');
  }
  assert.ok(!handRequest({ chat: 1.5 }) && !handRequest({ mode: 'draft' }) && !handRequest({ mode: 'settle' }));
  for (const status of ['done','blocked','question','answer','same','swap']) assert.ok(delivery({ status, text: '?' }));
  assert.ok(!delivery({ status: 'other', text: '?' }) && !delivery({ status: 'done', text: ' ' }));
  assert.ok(!clean(['1'], 'file 1') && clean(['1'], 'file 12') && !clean(['你好'], '你好呀'));
  assert.deepEqual(handTools(true, true, false), ['ask_member','reply_member','report_back']);
  assert.deepEqual(handTools(false, true), ['ask_member','reply_member']);
  const prefs: Prefs = { profile: 'balanced', mode: 'team', roles: { lead: 'codex' }, autonomy: 'auto', autopilot: false };
  assert.equal(assignee(fresh, prefs, ['claude','codex'], () => true), 'codex');
  assert.equal(assignee(fresh, prefs, ['claude','codex'], () => true, 'claude'), 'claude');
  const auto: Prefs = { ...prefs, mode: 'auto', roles: { owner: 'codex' } };
  const choices = ['claude', 'codex', 'gemini'];
  fresh.messages = [{ id: 'prior', role: 'agent', agent: 'gemini', status: 'done', createdAt: 2, parts: [{ type: 'text', text: 'completed' }] }];
  assert.equal(assignee(fresh, auto, choices, () => true), 'codex');
  assert.equal(assignee(fresh, { ...auto, roles: {} }, choices, () => true), 'gemini');
  assert.equal(assignee(fresh, { ...auto, roles: {} }, choices.slice(0, 2), () => true, undefined, pool => pool[1]), 'codex');
});

test('hand-over: withdraw races begin twenty times; a stop bypasses the execution lease', async t => {
  const { JobFiles, jobId } = await import('../host/jobFiles');
  const { step } = await import('../core/jobs');
  const root = mkdtempSync(join(tmpdir(), 'handover-'));
  const errors: string[] = [];
  const a = new JobFiles(root, () => {}, x => errors.push(x));
  const b = new JobFiles(root, () => {}, x => errors.push(x));
  t.after(() => { a.dispose(); b.dispose(); });
  await Promise.all([a.ready, b.ready]);
  const bad = join(root, 'collab', 'v1', 'jobs', 'a'.repeat(64) + '.json');
  for (const body of ['{', '{"v":2}']) {
    writeFileSync(bad, body);
    assert.deepEqual(await a.list(), []);
  }
  assert.equal(errors.length, 1);
  for (let i = 0; i < 20; i++) {
    const id = jobId('a', String(i), 'b');
    const j = await a.create({ id, v: 1, rev: 1, at: 1, since: 1, kind: 'work', quote: 'go', task: 'work',
      from: { chat: 'a', number: 1, name: 'a', member: 'claude', message: String(i), reply: 'r', window: 'a' },
      to: { chat: 'b', number: 2, name: 'b' }, turns: {}, fails: [], wake: 'go', state: 'sent',
      count: { runs: 0, proposals: 0, replies: 0, questions: 0, judges: 0, probes: 0, nudges: 0 } });
    const received = await a.change(id, x => step(Object.assign(x, { future: 'keep' }), { type: 'receive', host: 'b' }));
    assert.equal(Reflect.get(received!, 'future'), 'keep');
    const run = await b.run(id);
    assert.ok(run && !await a.run(id));
    try {
      const start = () => b.begin(id, { role: 'do', who: 'codex', message: 'r', window: 'b', at: 1 });
      const cancel = () => a.change(id, x => step(x, { type: 'withdraw' }));
      const winners = await Promise.all(i % 2 ? [start(), cancel()] : [cancel(), start()]);
      assert.equal(winners.filter(Boolean).length, 1);
      assert.ok(!await start());
      if (winners.some(x => x?.state === 'running')) {
        assert.ok((await a.change(id, x => step(x, { type: 'stop', by: 'card' })))?.stop);
      }
    } finally { run!(); }
    await b.change(id, x => step(x, { type: 'exit', side: 'to' }));
    await a.archive(id);
    assert.equal((await b.create(j)).state, 'closed');
    assert.equal(Reflect.get((await b.read(id))!, 'future'), 'keep');
    if (i === 19) {
      const path = join(root, 'collab', 'v1', 'jobs-closed', id + '.json');
      writeFileSync(path, JSON.stringify({ ...await b.read(id), ended: Date.now() - 8 * 86400000 }));
      const reopened = new JobFiles(root, () => {}, x => errors.push(x));
      try {
        await reopened.ready;
        assert.equal(existsSync(path), false);
        assert.equal((await reopened.read(jobId('a', '1', 'b')))?.state, 'closed');
      } finally { reopened.dispose(); }
    }
    if (!i) {
      const path = join(root, 'collab', 'v1', 'jobs', id + '.json');
      const future = JSON.stringify({ ...j, v: 2 });
      writeFileSync(path, future);
      await assert.rejects(a.create(j), /Unreadable/);
      assert.equal(readFileSync(path, 'utf8'), future);
    }
  }
});
