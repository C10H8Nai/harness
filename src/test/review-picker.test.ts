// Picking the reviewer (P01S05C01): who reviews an answer, how a chat remembers its pick, and what never hands it on.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pickReviewer, reviewBlocked, withValidReviewer } from '../core/members';
import { panelMemory, readPanelMemory } from '../core/restore';
import { Router } from '../core/router';
import { AGENT_IDS, messageText, type AgentAdapter, type AgentId, type AgentLimits, type AgentView, type Prefs, type ViewState } from '../core/types';
import { ChatSession } from '../host/session';
import { startHost, until } from './session-host';
import { fakeWebview, mock } from './vscode-mock';

process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'harness-review-'));
const defaults = require('../../package.json').contributes.configuration.properties;

const PREFS: Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'auto', autopilot: false };
const SPENT = "You've hit your usage limit. Try again in 2 days.";

test('review picker: the pick is checked on load and a new pick replaces the old one', () => {
  assert.deepEqual(withValidReviewer({ ...PREFS, reviewer: 'codex' }), { ...PREFS, reviewer: 'codex' });
  assert.deepEqual(withValidReviewer({ ...PREFS, reviewer: 'grok' } as unknown as Prefs), PREFS);
  assert.deepEqual(pickReviewer({ ...PREFS, reviewer: 'codex' }, 'gemini'), { ...PREFS, reviewer: 'gemini' });
  assert.equal('reviewer' in pickReviewer({ ...PREFS, reviewer: 'codex' }), false, 'automatic: no field at all');

  const memory = panelMemory('c1', true, { ...PREFS, reviewer: 'codex' });
  assert.equal(readPanelMemory(memory).prefs?.reviewer, 'codex');
  const broken = readPanelMemory({ ...memory, prefs: { ...PREFS, profile: 'max', reviewer: 'grok' } }).prefs;
  assert.deepEqual(broken, { ...PREFS, profile: 'max' }, 'an unknown reviewer only loses the pick');
});

test('review picker: the buttons say why a review cannot start, before anything is sent', () => {
  const view = (id: AgentId, more: Partial<AgentView> = {}): AgentView => ({ id, label: id, installed: true, enabled: true, busy: false, models: [], ...more });
  const soon = Date.now() / 1000 + 3600;
  const all = [view('claude'), view('codex', { limits: { fiveHour: { usedPercent: 100, resetsAt: soon }, updatedAt: 0 } }), view('gemini', { excluded: true })];
  assert.equal(reviewBlocked(all), undefined, 'automatic: two members');
  assert.equal(reviewBlocked(all, 'claude'), undefined);
  assert.match(reviewBlocked(all, 'codex')!, /^codex is out of its subscription quota \(.+\)\. Pick another reviewer\.$/, 'a full window counts');
  assert.equal(reviewBlocked(all, 'gemini'), 'not in this chat');
  assert.equal(reviewBlocked([view('claude'), view('codex', { enabled: false })], 'codex'), 'disabled in settings');
  assert.equal(reviewBlocked([view('claude'), view('codex', { excluded: true })]), 'A review needs a second available agent.');
  const reset = { fiveHour: { usedPercent: 100, resetsAt: Date.now() / 1000 - 60 }, updatedAt: 0 };
  assert.equal(reviewBlocked([view('codex', { limits: reset })], 'codex'), undefined, 'a window that already reset does not');
  // A review only reads: someone whose CLI can't be held to that doesn't review, and the author is no one else (P01S32C02).
  const held = [view('claude'), view('codex', { barred: { readonly: 'it never asks' } })];
  assert.equal(reviewBlocked(held, 'codex'), 'can’t work with “Read only” (it never asks)');
  assert.match(reviewBlocked(held, undefined, 'claude')!, /^Nobody here can work with “Read only”.*codex \(it never asks\)/);
  assert.equal(reviewBlocked(held, undefined, 'codex'), undefined);
});

/** A chat whose agents are stand-ins: every run is recorded (the classifier's apart) and none starts a CLI. */
function chatWith(fail: Partial<Record<AgentId, string>> = {}) {
  const runs: { agent: AgentId; prompt: string; classifier: boolean }[] = [];
  const limits: Partial<Record<AgentId, AgentLimits>> = {};
  const enabled = new Set<AgentId>(AGENT_IDS);
  const adapters = Object.fromEntries(
    AGENT_IDS.map((id) => [
      id,
      {
        id,
        detect: async () => ({ id, installed: true }),
        async run(req, onEvent) {
          runs.push({ agent: id, prompt: req.prompt, classifier: !!req.jsonSchema });
          const error = req.jsonSchema ? undefined : fail[id];
          if (error) return { ok: false, text: '', error };
          onEvent({ kind: 'text', delta: `${id}: done` });
          return { ok: true, text: `${id}: done` };
        },
      } satisfies AgentAdapter,
    ]),
  ) as unknown as Record<AgentId, AgentAdapter>;
  const router = new Router(
    () => ({ classifier: 'heuristic', affinity: defaults['harness.routing.affinity'].default, models: defaults['harness.models'].default, strengths: {} }),
    adapters,
    () => tmpdir(),
  );
  const session = new ChatSession(
    'panel',
    PREFS,
    {
      adapters,
      router,
      log: { info: () => {}, error: () => {} },
      cwd: () => tmpdir(),
      available: () => AGENT_IDS.filter((id) => enabled.has(id)),
      limits: () => limits,
      onLimits: () => {},
      onExhausted: (agent, exhausted) => (limits[agent] = { exhausted, updatedAt: Date.now() }),
      onRunEnd: () => {},
      maxIterations: () => 1,
      maxHandoffs: () => 3,
    },
    { save: async () => {}, setLast: async () => {} } as any,
    () => {},
    () => {},
    () => {},
  );
  const worked = (from = 0) => runs.slice(from).filter((r) => !r.classifier).map((r) => r.agent);
  const messages = () => session.orch.conversation.messages;
  const notices = () => messages().filter((m) => m.role === 'system').map(messageText);
  const reviews = () => messages().filter((m) => m.kind === 'review');
  return { session, runs, worked, messages, notices, reviews, limits, enabled };
}

test('review picker: the picked agent reviews read-only, the author too; automatic leaves the author out', async () => {
  const { session, runs, worked, messages, reviews } = chatWith();
  await session.run({ type: 'send', text: '@claude write the parser', prefs: PREFS });
  await session.run({ type: 'send', text: '@codex write the tests', prefs: PREFS });
  const [byClaude, byCodex] = messages().filter((m) => m.role === 'agent');

  let from = runs.length;
  for (const reviewer of ['codex', 'gemini', undefined, 'claude'] as const) session.setPrefs(pickReviewer(PREFS, reviewer));
  assert.equal(runs.length, from, 'picking a reviewer starts nobody');
  assert.equal(session.prefs.reviewer, 'claude');

  await session.run({ type: 'review', id: byClaude.id, reviewer: 'codex' });
  assert.deepEqual(worked(from), ['codex']);
  const picked = reviews().at(-1)!;
  assert.equal(picked.replyTo, byClaude.id);
  assert.equal(picked.route?.autonomy, 'readonly', 'read-only even when the chat may change files');
  assert.equal(picked.picked, true);
  assert.match(runs.at(-1)!.prompt, /review the work of your colleague Claude/);

  from = runs.length;
  await session.run({ type: 'review', id: byCodex.id });
  assert.equal(worked(from).length, 1);
  assert.notEqual(worked(from)[0], 'codex', 'automatic: never the author');
  assert.equal(reviews().at(-1)!.picked, undefined);

  from = runs.length;
  await session.run({ type: 'review', id: byCodex.id, reviewer: 'codex' });
  assert.deepEqual(worked(from), ['codex'], 'the author checks its own answer when picked');
  assert.match(runs.at(-1)!.prompt, /your own earlier answer/);
  assert.equal(reviews().at(-1)!.route?.reason, 'a second look at its own answer');

  // A review from the phone carries no pick: automatic, so not the author even when the chat remembers the author.
  session.setPrefs({ ...PREFS, reviewer: 'codex' });
  from = runs.length;
  await session.run({ type: 'review', id: byCodex.id });
  assert.equal(worked(from).length, 1);
  assert.notEqual(worked(from)[0], 'codex');
});

test('review picker: one member reviews only when picked; a picked agent that cannot run is reported, not replaced', async () => {
  const fail: Partial<Record<AgentId, string>> = { gemini: SPENT };
  const { session, runs, worked, messages, notices, reviews, limits, enabled } = chatWith(fail);
  const solo: Prefs = { ...PREFS, agents: ['codex'] };
  await session.run({ type: 'send', text: '@codex write the tests', prefs: solo });
  const work = messages().find((m) => m.role === 'agent')!;

  await session.run({ type: 'review', id: work.id });
  assert.equal(notices().at(-1), 'A review needs a second available agent.');
  await session.run({ type: 'review', id: work.id, reviewer: 'gemini' });
  assert.equal(notices().at(-1), 'Not taking part in this chat: Gemini. Add them in the Members menu under the input.');
  assert.deepEqual(worked(), ['codex'], 'neither starts anyone');
  await session.run({ type: 'review', id: work.id, reviewer: 'codex' });
  assert.deepEqual(worked(), ['codex', 'codex'], 'the only member reviews when picked');

  // Gemini runs out of quota mid-review: the review ends there and nobody takes over.
  session.setPrefs(PREFS);
  await session.run({ type: 'review', id: work.id, reviewer: 'gemini' });
  const failed = reviews().at(-1)!;
  assert.equal(failed.agent, 'gemini');
  assert.equal(failed.outOfQuota, true);
  assert.deepEqual(worked(), ['codex', 'codex', 'gemini'], 'no takeover');

  // Known to be out of quota: a new review and the retry both say so, and start nobody.
  assert.ok(limits.gemini?.exhausted);
  await session.run({ type: 'review', id: work.id, reviewer: 'gemini' });
  assert.match(notices().at(-1)!, /^Gemini is out of its subscription quota \(.+\)\. Pick another reviewer\.$/);
  await session.run({ type: 'rerun', id: failed.id, stronger: false });
  assert.match(notices().at(-1)!, /^Gemini is out of its subscription quota/);
  assert.deepEqual(worked(), ['codex', 'codex', 'gemini']);

  // The quota is back: the retry stays with Gemini and is still the review of the same answer.
  delete limits.gemini;
  delete fail.gemini;
  await session.run({ type: 'rerun', id: failed.id, stronger: false });
  assert.deepEqual(worked(), ['codex', 'codex', 'gemini', 'gemini'], 'the retry stays with the picked reviewer');
  const retried = runs.at(-1)!.prompt;
  assert.match(retried, /review the work of your colleague Codex/);
  assert.match(retried, /Codex's answer:\n"""\ncodex: done/);
  assert.match(retried, /First line: the verdict/);

  // A window still full counts as known too; so does Gemini turned off in the settings, also for the retry.
  limits.gemini = { fiveHour: { usedPercent: 100, resetsAt: Date.now() / 1000 + 3600 }, updatedAt: Date.now() };
  await session.run({ type: 'review', id: work.id, reviewer: 'gemini' });
  assert.match(notices().at(-1)!, /^Gemini is out of its subscription quota/);
  delete limits.gemini;
  enabled.delete('gemini');
  await session.run({ type: 'rerun', id: failed.id, stronger: false });
  assert.equal(notices().at(-1), 'Unavailable: Gemini, skipping.');
  assert.deepEqual(worked(), ['codex', 'codex', 'gemini', 'gemini']);
  assert.ok(notices().length >= 6 && messages().filter((m) => m.role === 'system').every((m) => m.replyTo), 'every reason points at its message');
});

// ---------- The extension host: each tab remembers its reviewer ----------

type Web = ReturnType<typeof fakeWebview>;
const latest = (web: Web) => web.posted.filter((m) => m.type === 'state').at(-1)?.state as ViewState;
async function snapshot(web: Web) {
  await web.send({ type: 'ready' });
  return latest(web);
}

test('review picker: tabs keep their own reviewer, a new tab inherits the pick, a reload brings each back', async (t) => {
  const { sidebar, restore, context, dispose } = startHost();
  t.after(dispose);
  await snapshot(sidebar);
  await until(() => latest(sidebar)?.agents.every((a) => a.installed) || undefined, 'agents installed');

  const opening = mock.commands.get('harness.openInEditor')!();
  await until(() => sidebar.posted.at(-1)?.type === 'takeDraft' || undefined, 'draft requested');
  await sidebar.send({ type: 'sidebarDraft', draft: { text: '', attachments: [] } });
  await opening;
  const a = mock.panels.at(-1)!;
  await a.webview.send({ type: 'prefs', picked: 'reviewer', prefs: { ...PREFS, profile: 'max', reviewer: 'codex' } });
  assert.equal((await snapshot(a.webview)).prefs.reviewer, 'codex');
  await a.webview.send({ type: 'newChat' });
  const b = mock.panels.at(-1)!;
  const fresh = (await snapshot(b.webview)).prefs;
  assert.equal(fresh.profile, 'max', 'a new tab takes the last prefs');
  assert.equal(fresh.reviewer, 'codex');
  assert.equal(context.globalState.get('harness.prefs').reviewer, 'codex');

  await b.webview.send({ type: 'prefs', prefs: { ...PREFS, reviewer: 'gemini' } });
  assert.equal((await snapshot(a.webview)).prefs.reviewer, 'codex', 'each tab its own');
  await sidebar.send({ type: 'prefs', prefs: { ...PREFS, reviewer: 'claude' } });
  assert.equal(context.workspaceState.get('harness.sidebarPrefs').reviewer, 'claude', 'the sidebar remembers its own');

  assert.equal(context.globalState.get('harness.prefs').reviewer, 'codex');
  await b.webview.send({ type: 'prefs', picked: 'reviewer', prefs: PREFS });
  assert.equal(context.globalState.get('harness.prefs').reviewer, undefined);
  const reloaded = restore(panelMemory(latest(a.webview).conversation.id, true, latest(a.webview).prefs));
  await reloaded.done;
  assert.equal((await snapshot(reloaded.panel.webview)).prefs.reviewer, 'codex');
});
