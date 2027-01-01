// Telegram: the markdown converter, the window lease, and the bridge end to end — the real extension host
// (vscode mocked, fake CLIs) talking to a fake Bot API server over HTTP.
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { listenLocal } from '../core/proc';
import { fakeCli } from './helpers';
import type { ViewState } from '../core/types';
import { activate, deactivate } from '../extension';
import { setLocale, t as strings } from '../i18n';
import { silentCli, startHost } from './session-host';
import { chunkMarkdown, markdownToHtml } from '../host/telegram/format';
import { Lease } from '../host/telegram/lease';
import * as vscode from './vscode-mock';

// Exercise local history in a private home, never in the developer's profile.
process.env.HOME = process.env.USERPROFILE = mkdtempSync(join(tmpdir(), 'harness-home-'));
vscode.env.remoteName = undefined;
process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'harness-codex-'));

test('telegram format: markdown becomes the HTML subset Telegram takes', () => {
  assert.equal(markdownToHtml('## План\n**Важно**: `a<b>` и *курсив*, snake_case_name'), '<b>План</b>\n<b>Важно</b>: <code>a&lt;b&gt;</code> и <i>курсив</i>, snake_case_name');
  assert.equal(markdownToHtml('```ts\nif (a < b) {}\n```'), '<pre><code class="language-ts">if (a &lt; b) {}</code></pre>');
  assert.equal(markdownToHtml('- [x] готово\n- пункт\n> цитата'), '☑ готово\n• пункт\n<blockquote>цитата</blockquote>');
  assert.equal(markdownToHtml('[доки](https://example.com/a?b=1&c=2) и [локальный](src/a.ts)'), '<a href="https://example.com/a?b=1&amp;c=2">доки</a> и [локальный](src/a.ts)');
  assert.equal(markdownToHtml('```\nне закрыт'), '<pre><code>не закрыт</code></pre>', 'a cut-off stream still renders');
});

test('telegram format: long answers split at line breaks; a split code block is closed and reopened', () => {
  const para = (n: number) => `Абзац ${n}. ${'слово '.repeat(60)}`;
  const text = [para(1), '', para(2), '', '```js', ...Array.from({ length: 40 }, (_, i) => `const x${i} = ${i};`), '```', '', para(3)].join('\n');
  const chunks = chunkMarkdown(text, 600);
  assert.ok(chunks.length > 2);
  assert.ok(chunks.every((c) => c.length <= 600), chunks.map((c) => c.length).join());
  for (const c of chunks) assert.equal((c.match(/```/g) ?? []).length % 2, 0, `balanced fences:\n${c}`);
  const words = (x: string) => x.replace(/```js\n|```\n?/g, '').replace(/\s+/g, ' ').trim();
  assert.equal(words(chunks.join('\n')), words(text), 'nothing lost or duplicated');
  assert.deepEqual(chunkMarkdown('коротко'), ['коротко']);
  assert.ok(chunkMarkdown('x'.repeat(9000)).every((c) => c.length <= 3500));
});

test('telegram lease: one window serves the bot; another takes it over on request or when the first is gone', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'harness-lease-')), 'telegram.lock');
  const a = new Lease(file, 'project-a', process.pid);
  const b = new Lease(file, 'project-b', process.ppid);
  assert.equal(a.acquire(), true);
  assert.equal(b.acquire(), false, 'the first window holds it');
  assert.equal(b.heldBy(), 'project-a');
  assert.equal(b.acquire(true), true, 'taken over on request');
  assert.equal(a.renew(), false, 'the first window learns it lost the lease');
  b.release();
  assert.equal(a.acquire(), true);
  const gone = new Lease(file, 'project-c', 2 ** 22 + 12345);
  a.release();
  gone.acquire();
  assert.equal(a.acquire(), true, "a dead window's lease is free");
});

// ---------- End to end ----------

interface Call {
  method: string;
  body: any;
  /** sendMessage: the id the server gave the message. */
  id?: number;
}

/** A fake Bot API: records calls, hands out queued updates to getUpdates. */
async function fakeTelegram() {
  const calls: Call[] = [];
  const updates: any[] = [];
  let nextUpdate = 1;
  let nextMessage = 100;
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', async () => {
      const method = req.url!.split('/').pop()!;
      const body = raw ? JSON.parse(raw) : {};
      const reply = (result: unknown) => res.end(JSON.stringify({ ok: true, result }));
      if (method === 'getUpdates') {
        // Long poll, shortened: wait a little for something to hand out.
        for (let i = 0; i < 10 && !updates.some((u) => u.update_id >= body.offset); i++) await new Promise((r) => setTimeout(r, 30));
        return reply(updates.filter((u) => u.update_id >= body.offset));
      }
      const call: Call = { method, body };
      calls.push(call);
      if (method === 'getMe') return reply({ id: 1, username: 'harness_test_bot' });
      if (method === 'sendMessage') {
        call.id = nextMessage++;
        return reply({ message_id: call.id, date: now(), chat: { id: body.chat_id, type: 'private' }, text: body.text });
      }
      return reply(true);
    });
  });
  const port = await listenLocal(server);
  const chat = (id: number) => ({ id, type: 'private' });
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    sent: (chatId = OWNER) => calls.filter((c) => c.method === 'sendMessage' && c.body.chat_id === chatId),
    say(text: string, chatId = OWNER, extra: object = {}) {
      updates.push({ update_id: nextUpdate++, message: { message_id: nextMessage++, date: now(), chat: chat(chatId), from: { id: chatId }, text, ...extra } });
    },
    tap(data: string, chatId = OWNER) {
      updates.push({ update_id: nextUpdate++, callback_query: { id: `cb${nextUpdate}`, from: { id: chatId }, data, message: { message_id: 1, date: now(), chat: chat(chatId) } } });
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

test('the fake Bot API listens on fetch-compatible ports across 200 restarts', async () => {
  for (let i = 0; i < 200; i++) {
    const api = await fakeTelegram();
    try {
      const res = await fetch(api.url + '/getMe', { method: 'POST', body: '{}', headers: { connection: 'close' } });
      assert.equal(res.ok, true);
    } finally { await api.close(); }
  }
});

const OWNER = 777;
const now = () => Math.floor(Date.now() / 1000);

async function until<T>(fn: () => T | undefined | false, what: string, ms = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('telegram boundary: the same request at all access levels stays local until sent on the desktop', async t => {
  const { Controller } = await import('../host/controller');
  const { readdirSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'harness-tg-'));
  const before = { path: vscode.mock.workspaceDir, settings: vscode.mock.settings };
  vscode.mock.workspaceDir = dir;
  vscode.mock.settings = { 'harness.routing.classifier': 'heuristic', 'harness.language': 'en' };
  const ctrl = new Controller({
    subscriptions: [], extensionUri: vscode.Uri.file(resolve(__dirname, '..')),
    globalStorageUri: vscode.Uri.file(join(dir, 'profile')), storageUri: vscode.Uri.file(join(dir, 'workspace')),
    globalState: vscode.memento(), workspaceState: vscode.memento(), secrets: vscode.secretStorage(),
  } as any, { ...vscode.window.createOutputChannel(), warn: () => {} } as any, join(dir, 'private'));
  t.after(async () => {
    await ctrl.shutdown();
    ctrl.dispose();
    vscode.mock.workspaceDir = before.path;
    vscode.mock.settings = before.settings;
  });
  const store = ctrl['store'], desk = ctrl['desk']!;
  await store.ready;
  const a = ctrl['target'], b = ctrl['createSession']('panel');
  const panel = vscode.fakePanel();
  ctrl['bindPanel'](b, panel as any);
  ctrl['connectPanel'](b, panel as any);
  const source = a.orch.conversation.id;
  const accesses: string[] = [], seen: string[] = [], targets: string[] = [];
  for (const agent of ['claude', 'codex']) {
    ctrl['statuses'][agent] = { id: agent, installed: true, version: '3.0.0' };
    const adapter = ctrl['adapters'][agent];
    adapter.readLimits = async () => undefined;
    adapter.run = async req => {
      if (req.once) targets.push(agent);
      else {
        seen.push([req.prompt, req.systemPrompt, ...req.memberTools ?? []].join('\n'));
        accesses.push(req.autonomy);
      }
      // Try to delegate whenever the bridge lets the model see the tool.
      if (req.memberTools?.includes('hand_over') && !req.once)
        await new Promise(resolve => req.memberTool!('hand_over', { chat: 2, task: 'TASK', member: 'codex', after: 'tell' },
          value => { resolve(value); return true; }));
      if (req.once) await new Promise(resolve => req.memberTool!('report_back', { status: 'done', text: 'OK' },
        value => { resolve(value); return true; }));
      return { ok: true, text: 'ok' };
    };
    for (const c of [a.orch.conversation, b.orch.conversation]) c.messages.push({ id: agent, agent, role: 'agent',
      status: 'done', createdAt: Date.now(), parts: [{ type: 'text', text: 'previous' }] });
  }
  for (const c of [a.orch.conversation, b.orch.conversation]) {
    await store.use(c, () => store.save(c, false));
    await store.numbers!.assign(c.id);
  }
  await store.windows!.update([source, b.orch.conversation.id]);
  const phone = ctrl['telegramTarget'](a);
  const text = '叫 #2 做';
  const closed = () => readdirSync(desk.files['closed']).filter(f => f.endsWith('.json'));
  const levels = ['readonly', 'auto', 'full'] as const;
  for (const autonomy of levels) {
    await phone.post({ type: 'send', text, phone: true, prefs: { ...a.prefs, mode: 'auto', autonomy }, to: ['claude'] });
    assert.equal((await desk.files.list()).length + closed().length, 0);
    assert.equal(ctrl['target'].orch.conversation.id, source);
  }
  assert.deepEqual(accesses, levels);
  assert.deepEqual(targets, []);
  assert.doesNotMatch(seen.join('\n'), /hand_over|report_back/);
  await ctrl['handle'](a, { type: 'send', text, to: ['claude'], prefs: a.prefs });
  assert.match(seen[3], /hand_over/);
  await until(() => closed().length, 'desktop delivery');
  assert.deepEqual(targets, ['codex']);
  assert.equal(closed().length, 1);
  assert.equal(ctrl['target'].orch.conversation.id, source);
});

test('telegram bridge: link a chat with a one-time code, then watch and steer the team from it', async () => {
  const tg = await fakeTelegram();
  const root = mkdtempSync(join(tmpdir(), 'harness-tg-'));
  vscode.mock.workspaceDir = join(root, 'project');
  mkdirSync(vscode.mock.workspaceDir);
  vscode.mock.settings = {
    'harness.agents.claude.path': fakeCli('claude-stream.jsonl'),
    'harness.agents.codex.path': fakeCli('codex-stream.jsonl'),
    'harness.agents.gemini.path': fakeCli('gemini-stream.jsonl'),
    'harness.routing.classifier': 'heuristic',
    'harness.language': 'ru',
    'harness.telegram.apiUrl': tg.url,
  };
  const context: any = {
    subscriptions: [],
    extensionUri: vscode.Uri.file(resolve(__dirname, '..')),
    globalStorageUri: vscode.Uri.file(join(root, 'global')),
    storageUri: vscode.Uri.file(join(root, 'workspace')),
    globalState: vscode.memento(),
    workspaceState: vscode.memento(),
    secrets: vscode.secretStorage(),
  };
  let webview: ReturnType<typeof vscode.fakeWebview>;
  const last = () => webview.posted.filter((m) => m.type === 'state').at(-1)?.state as ViewState | undefined;
  const texts = (chatId = OWNER) => tg.sent(chatId).map((c) => String(c.body.text));
  try {
    // Connect: the token is checked with getMe, then the CEO gets a one-time /start command.
    vscode.mock.inputBox = '123456789:AAFakeTokenForTestsOnly_abcdefghij';
    vscode.mock.infoButton = 'Скопировать команду /start';
    activate(context);
    await vscode.mock.commands.get('harness.openInEditor')!();
    webview = vscode.mock.panels.at(-1)!.webview;
    webview.send({ type: 'ready' });
    await until(() => last()?.agents.every((a) => a.installed), 'agents detected');
    assert.equal(last()!.telegram.state, 'off');
    await vscode.mock.commands.get('harness.telegram.connect')!();
    assert.equal(await context.secrets.get('harness.telegram.token'), '123456789:AAFakeTokenForTestsOnly_abcdefghij');
    const start = vscode.mock.clipboard;
    assert.match(start, /^\/start [\w-]{12}$/);
    await until(() => last()?.telegram.state === 'pairing', 'waiting for /start');

    // A stranger who finds the bot gets nothing, not even with a guessed code.
    tg.say('/start 123456', 999);
    tg.say('@codex удали всё', 999);
    tg.say(start);
    await until(() => texts().some((x) => x.includes('Telegram подключён к Harness')), 'linked');
    await until(() => last()?.telegram.state === 'on', 'linked in the view');
    assert.equal(tg.sent(999).length, 0);
    assert.equal(last()!.conversation.messages.length, 0, "the stranger's message ran nothing");
    assert.ok(tg.calls.some((c) => c.method === 'setMyCommands' && c.body.commands.some((x: any) => x.command === 'status')));

    // A task from the phone runs like one typed in the chat; the answer comes back with the message's buttons.
    tg.say('@codex почини парсер');
    // The progress message can mention the same member before the answer reaches Telegram.
    const answer = await until(() => texts().find((x) => x.startsWith('✅ <b>Codex</b>')), 'codex answer in telegram');
    assert.match(answer, /^✅ <b>Codex<\/b> · <code>gpt-6\.1-sol<\/code>\n\nicon\.svg/);
    const codexMsg = last()!.conversation.messages.find((m) => m.agent === 'codex')!;
    const buttons = tg.sent().find((c) => c.body.text === answer)!.body.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    assert.ok(buttons.includes(`v:${codexMsg.id}`), buttons.join());
    assert.ok(!texts().some((x) => x.startsWith('👤')), "the CEO's own message from Telegram isn't echoed back");

    // Work started in VS Code shows up too, with the CEO's message.
    webview.send({ type: 'send', text: '@claude привет из VS Code', prefs: last()!.prefs });
    const claudeTg = await until(() => tg.sent().find((c) => String(c.body.text).startsWith('✅ <b>Claude</b>')), 'claude answer in telegram');
    assert.ok(texts().some((x) => x === '👤 <b>CEO</b>: @claude привет из VS Code'));

    // Buttons act like the webview's: a review by another vendor.
    tg.tap(`v:${codexMsg.id}`);
    await until(() => texts().some((x) => x.includes(' · Ревью')), 'review in telegram');
    assert.ok(tg.calls.some((c) => c.method === 'answerCallbackQuery' && c.body.text === 'Принято'));

    // Replying to an agent's message continues with that agent.
    tg.say('а подробнее?', OWNER, { reply_to_message: { message_id: claudeTg.id, date: now(), chat: { id: OWNER, type: 'private' } } });
    await until(() => last()?.conversation.messages.some((m) => m.role === 'user' && m.parts.some((p: any) => p.text === '@claude а подробнее?')), 'reply goes to Claude');
    await until(() => !last()?.running, 'claude answered');

    // Settings and pins from the phone reach every view.
    tg.say('/mode team');
    await until(() => last()?.prefs.mode === 'team', 'mode from telegram');
    tg.say('/model gemini gemini-4-hydrogen-low');
    await until(() => last()?.prefs.models?.gemini === 'gemini-4-hydrogen-low', 'pin from telegram');
    tg.say('/model gemini not-a-model');
    await until(() => texts().some((x) => x.startsWith('У Gemini нет такой модели')), 'a built-in agent takes listed models only');

    // A member's CLI may list dozens of models: ten get buttons, the rest go by name, one it didn't list too (P01S10C03).
    const oc = join(root, 'opencode');
    writeFileSync(
      oc,
      `#!/usr/bin/env node\nconst a = process.argv[2];\nconsole.log(a === 'models' ? Array.from({ length: 12 }, (_, i) => 'lmstudio/m' + i).join('\\n') : '2.4.5');\n`,
    );
    chmodSync(oc, 0o755);
    if (process.platform === 'win32') writeFileSync(`${oc}.cmd`, '@node "%~dp0opencode" %*\r\n');
    vscode.changeSetting('harness.extraAgents', [{ id: 'maid', type: 'opencode', label: 'Maid', path: oc, enabled: true }]);
    // Turned on in the settings, it shows no quota windows before it ever runs.
    const maid = () => last()?.agents.find((a) => a.id === 'maid');
    await until(() => maid()?.models.length === 12 && maid()?.limits?.fiveHour === null && maid()?.limits?.weekly === null, 'member models, no quota');
    tg.say('/model maid');
    const menu = await until(() => tg.sent().find((c) => String(c.body.text).startsWith('Модель для Maid')), 'member model menu');
    assert.equal(menu.body.reply_markup.inline_keyboard.length, 11, 'Auto and ten models');
    assert.match(String(menu.body.text), /Всего моделей: 12/);
    tg.say('/model maid lmstudio/not-listed');
    await until(() => last()?.prefs.models?.maid === 'lmstudio/not-listed', 'a model the member did not list');
    vscode.changeSetting('harness.extraAgents', []);
    tg.say('/access full');
    await until(() => texts().some((x) => x.startsWith('⚠️ Полный доступ')), 'full access asks first');
    assert.equal(last()!.prefs.autonomy, 'auto');
    const confirm = tg.sent().reverse().find((c) => String(c.body.text).startsWith('⚠️ Полный доступ'))!;
    tg.tap(confirm.body.reply_markup.inline_keyboard[0][0].callback_data);
    await until(() => last()?.prefs.autonomy === 'full', 'full access confirmed');

    tg.say('/status');
    const status = await until(() => texts().find((x) => x.startsWith('🧭 <b>Harness</b> · test-project')), 'status');
    assert.match(status, /Режим: Команда · Расход лимитов: Баланс · Доступ: Полный доступ · Автопилот: вкл/);
    assert.match(status, /<b>Gemini<\/b> — свободен · .*📌 <code>gemini-4-hydrogen-low<\/code>/);

    // A new chat from the phone is announced; old messages are not replayed.
    const before = texts().length;
    tg.say('/new');
    await until(() => texts().slice(before).includes('🆕 Новый чат'), 'new chat announced');
    await until(() => last()?.conversation.messages.length === 0, 'the views show the new chat');

    // With a title, the phone shows it instead of CEO, escaped for Telegram's HTML.
    webview.send({ type: 'look', agent: 'user', change: { title: 'R&D <Lead>' } });
    await until(() => last()?.looks?.user?.title === 'R&D <Lead>' || undefined, 'title saved');
    webview.send({ type: 'send', text: '@claude ещё раз', prefs: last()!.prefs });
    await until(() => texts().includes('👤 <b>R&amp;D &lt;Lead&gt;</b>: @claude ещё раз') || undefined, 'mirrored under the title');
  } finally {
    for (const d of context.subscriptions) d.dispose?.();
    await tg.close();
  }
});

async function pairedHost(settings: Record<string, unknown> = {}) {
  const tg = await fakeTelegram();
  const root = mkdtempSync(join(tmpdir(), 'harness-mobile-'));
  const control = { calls: join(root, 'calls'), release: join(root, 'release') };
  const host = startHost({ settings: { 'harness.telegram.apiUrl': tg.url, 'harness.agents.claude.path': silentCli(control), ...settings } });
  const a = host.restore({});
  await a.done;
  await a.panel.webview.send({ type: 'focus' });
  await a.panel.webview.send({ type: 'ready' });
  const state = (panel: typeof a.panel) => host.states(panel.webview).at(-1)!;
  await until(() => state(a.panel)?.agents.every((x) => x.installed), 'agents ready');
  vscode.mock.inputBox = '123456789:AAFakeTokenForTestsOnly_abcdefghij';
  vscode.mock.infoButton = strings().telegram.copyCommand;
  await vscode.mock.commands.get('harness.telegram.connect')!();
  tg.say(vscode.mock.clipboard);
  await until(() => state(a.panel)?.telegram.state === 'on', 'phone linked');
  return { tg, host, control, a: a.panel, state };
}

test('telegram tabs: consecutive messages share local admission and acknowledge the second task', async (t) => {
  const { tg, host, control, a, state } = await pairedHost();
  t.after(async () => { host.dispose(); await tg.close(); });
  tg.say('@claude first phone task');
  tg.say('@claude second phone task');
  await until(() => tg.sent().some(c => c.body.text === strings().telegram.queued(1)), 'queued receipt');
  await until(() => state(a).queue.length === 1, 'queued on desktop');
  assert.equal(state(a).conversation.messages.filter(m => m.role === 'user').length, 1);
  writeFileSync(control.release, '');
  const id = state(a).conversation.id;
  const saved = await until(() => {
    const chat = host.onDisk(id);
    return chat?.messages.filter(m => m.role === 'agent' && m.status === 'done').length === 2 ? chat : undefined;
  }, 'both phone tasks saved');
  assert.deepEqual(saved.messages.filter(m => m.role === 'user').map(m => m.parts[0]), [
    { type: 'text', text: '@claude first phone task' }, { type: 'text', text: '@claude second phone task' },
  ]);
});

test('telegram tabs: a phone can interrupt its own run, and each button keeps its original target', async (testContext) => {
  const { tg, host, a, state } = await pairedHost();
  testContext.after(async () => { host.dispose(); await tg.close(); });
  const words = strings().telegram;
  const button = (value: string) => tg.sent().flatMap((c) => c.body.reply_markup?.inline_keyboard.flat() ?? [])
    .find((b) => b.callback_data === value)?.callback_data as string | undefined;
  async function tap(key: string, response?: string) {
    const before = tg.calls.length;
    tg.tap(key);
    await until(() => tg.calls.slice(before).find((c) => c.method === 'answerCallbackQuery' && c.body.text === response), key);
  }
  tg.say('@codex completed in A');
  await until(() => tg.sent().some((c) => String(c.body.text).includes('<b>Codex</b>')), 'Codex answer');
  const previous = state(a).conversation.messages.find((m) => m.agent === 'codex')!;
  const rerun = await until(() => button('v:' + previous.id), 'review action');
  tg.say('@claude hold A');
  await until(() => state(a).running, 'phone started A');
  const aStop = await until(() => button('x:' + state(a).conversation.id), 'A stop button');
  tg.say('queue A');
  await until(() => state(a).queue.some((q) => q.text === 'queue A') && tg.sent().some((c) => c.body.text === words.queued(1)), 'queued while running');
  tg.say('/access full');
  const aConfirm = await until(() => button('P:access:full!:' + state(a).conversation.id), 'A confirmation');

  await a.webview.send({ type: 'newChat' });
  const b = vscode.mock.panels.at(-1)!;
  await b.webview.send({ type: 'ready' });
  await a.webview.send({ type: 'focus' });
  await b.webview.send({ type: 'focus' });
  tg.say('@claude hold B');
  await until(() => state(b).running, 'input follows B');
  assert.ok(state(a).running);
  await tap('x:', words.otherChat);
  await tap('P:access:full!', words.otherChat);
  assert.equal(state(a).prefs.autonomy, 'auto');
  assert.equal(state(b).prefs.autonomy, 'auto');
  await tap(aConfirm);
  await until(() => state(a).prefs.autonomy === 'full', 'only A elevated');
  await tap(rerun, words.busy);
  await tap('v:missing', words.busy);
  await tap('m:missing', words.otherChat);
  await tap('m:' + previous.id);
  await until(() => tg.sent().some((c) => String(c.body.text).startsWith('📄 <b>Codex</b>')), 'read full answer while B runs');
  await tap(aStop, words.stopped);
  await until(() => !state(a).running && !state(a).queue.length, 'stop only A');
  assert.ok(state(b).running);
  assert.equal(state(b).prefs.autonomy, 'auto');
  await tap(rerun, words.accepted);
  await until(() => state(a).conversation.messages.some((m) => m.kind === 'review'), 'review added to A');
  assert.ok(!state(b).conversation.messages.some((m) => m.kind === 'review'));
  tg.say('/stop');
  await until(() => !state(b).running, 'phone command stops B');
  await tap('v:missing', words.otherChat);
});

test('telegram tabs: closing the only editor keeps its phone chat running and restores it to the sidebar', async (testContext) => {
  const { tg, host, a, state, control } = await pairedHost();
  testContext.after(async () => { host.dispose(); await tg.close(); });
  const id = state(a).conversation.id;
  tg.say('@claude answer after the tab closes');
  await until(() => state(a).running, 'first mobile task started');
  a.dispose();
  writeFileSync(control.release, '');
  await until(() => tg.sent().some((c) => String(c.body.text).includes('<b>Claude</b>')), 'reply from closed editor');
  // Closing the tab stops desktop work only (P01S01C03): the run the phone started finished.
  await until(() => host.onDisk(id)?.messages.some((m) => m.role === 'agent' && m.status === 'done'), 'the phone run finished');
  unlinkSync(control.release);
  tg.say('@claude second mobile task');
  await until(() => host.onDisk(id)?.messages.some((m) => m.role === 'user' && m.parts.some((p) => p.type === 'text' && p.text.includes('second mobile task'))), 'new input uses closed editor');
  tg.say('/stop');
  await until(() => tg.sent().some((c) => c.body.text === strings().telegram.stopped), 'phone can stop closed editor');
  await deactivate();
  const saved = host.onDisk(id)!;
  assert.ok(saved.messages.some((m) => m.role === 'user' && m.parts.some((p) => p.type === 'text' && p.text.includes('second mobile task'))));
  assert.equal(host.context.workspaceState.get('harness.lastConversation'), id);
  host.dispose();
  const next = startHost({ saved: [saved], workspaceState: host.context.workspaceState });
  testContext.after(next.dispose);
  await next.sidebar.send({ type: 'ready' });
  await until(() => next.states(next.sidebar).at(-1)?.conversation.id === id, 'restart picks up the phone chat');
  assert.equal(next.states(next.sidebar).at(-1)!.conversation.messages.at(-1)?.status, 'stopped');
});

test('telegram members: a built-in member this computer never had is nobody to the phone either (P01S32C01)', async (testContext) => {
  // Neither CLI is in reach: only Node and Windows itself are on PATH, and the home folder is this file's own.
  const path = process.env.PATH;
  testContext.after(() => void (process.env.PATH = path));
  process.env.PATH = [dirname(process.execPath), ...(process.platform === 'win32' ? [join(process.env.SystemRoot!, 'System32')] : [])].join(delimiter);
  const { tg, host, a, state } = await pairedHost({ 'harness.agents.codex.path': undefined, 'harness.agents.gemini.path': undefined });
  testContext.after(async () => { host.dispose(); await tg.close(); });
  assert.deepEqual(state(a).agents.map((x) => x.id), ['claude']);
  const nobody = () => tg.sent().filter((c) => c.body.text === 'Members: Claude.').length;
  // By name, by the start of its id, and from a button sent while it was still listed.
  for (const [i, ask] of [() => tg.say('/model codex'), () => tg.say('/model gem'), () => tg.tap('M:codex')].entries()) {
    ask();
    await until(() => nobody() === i + 1, `answer ${i + 1}`);
  }
  tg.say('/model cla');
  await until(() => tg.sent().some((c) => c.body.text === strings().telegram.modelFor('Claude')), 'Claude by the start of its id');
});

test('telegram members: the phone shows and uses the target chat\'s members only', async (testContext) => {
  const { tg, host, a, state } = await pairedHost();
  testContext.after(async () => { host.dispose(); await tg.close(); });
  const keys = (c: { body: any }): string[] => (c.body.reply_markup?.inline_keyboard.flat() ?? []).map((b: any) => String(b.callback_data));
  await a.webview.send({ type: 'prefs', prefs: { ...state(a).prefs, agents: ['codex'] } });

  tg.say('/status');
  const status = String((await until(() => tg.sent().find((c) => String(c.body.text).startsWith('🧭')), 'status')).body.text);
  assert.match(status, /<b>Claude<\/b> — off/);
  assert.match(status, /<b>Gemini<\/b> — off/);
  assert.doesNotMatch(status, /<b>Codex<\/b> — off/);
  tg.say('/model');
  const models = await until(() => tg.sent().find((c) => String(c.body.text).startsWith(strings().telegram.models)), 'model menu');
  assert.deepEqual(keys(models), ['M:codex']);
  assert.deepEqual(String(models.body.text).split('\n').slice(1), [strings().telegram.unpinned('Codex')], 'the list names the members only');
  const leftOut = 'Not taking part in this chat: Gemini. Add them in the Members menu under the input.';
  tg.say('/model gemini');
  await until(() => tg.sent().some((c) => c.body.text === leftOut), '/model for an agent left out');
  tg.tap('pin:gemini:-');
  await until(() => tg.calls.some((c) => c.method === 'answerCallbackQuery' && c.body.text === leftOut), 'an old pin button');

  tg.say('@gemini draw the board');
  await until(() => tg.sent().some((c) => String(c.body.text).startsWith('ℹ️ Not taking part in this chat: Gemini')), 'notice on the phone');
  assert.ok(!state(a).conversation.messages.some((m) => m.agent === 'gemini'));
  tg.say('@codex fix the parser');
  const answer = await until(() => state(a).conversation.messages.find((m) => m.agent === 'codex' && m.status === 'done'), 'Codex answered');
  await until(() => tg.sent().some((c) => keys(c).includes('s:' + answer.id)), 'answer with its buttons');
  assert.ok(!tg.calls.some((c) => keys(c).includes('v:' + answer.id)), 'one member: no review button');
  tg.tap('v:' + answer.id);
  await until(() => tg.sent().some((c) => c.body.text === 'ℹ️ A review needs a second available agent.'), 'an old review button');
  assert.ok(!state(a).conversation.messages.some((m) => m.kind === 'review'));
});

test('telegram bridge: the "who is working" message comes and goes, the plan card follows the tasks, bad markup falls back to text', async () => {
  setLocale('ru');
  const { TelegramBridge } = await import('../host/telegram/bridge');
  const { TelegramError } = await import('../host/telegram/api');
  const calls: { method: string; text?: string; id?: number }[] = [];
  let next = 1;
  const bot: any = {
    getUpdates: (_offset: number, signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
    send: async (_chat: number, text: string) => {
      if (!nested(text)) throw new TelegramError('sendMessage', 400, "Bad Request: can't parse entities: can't find end tag");
      calls.push({ method: 'send', text, id: next });
      return { message_id: next++, date: now(), chat: { id: OWNER, type: 'private' } };
    },
    edit: async (_chat: number, id: number, text: string) => void calls.push({ method: 'edit', text, id }),
    delete: async (_chat: number, id: number) => void calls.push({ method: 'delete', id }),
    answer: async () => {},
    setCommands: async () => {},
    deleteWebhook: async () => {},
  };
  const conv: any = { id: 'c1', title: 'x', createdAt: 0, updatedAt: 0, sessions: {}, messages: [] };
  let running = false;
  const state = () => ({ conversation: conv, history: [], agents: [], running, queue: [], prefs: { mode: 'auto', profile: 'balanced', autonomy: 'auto', autopilot: true }, workspace: 'w', trusted: true, locale: 'ru', telegram: { state: 'on' } }) as any;
  const bridge = new TelegramBridge({ bot, host: { state, post: async () => {}, locate: () => undefined }, log: { info: () => {}, error: () => {} }, chatId: OWNER, onPaired: () => {}, onUnauthorized: () => {} });
  const settle = async () => {
    bridge.schedule();
    await new Promise((r) => setTimeout(r, 450));
    await bridge.flushed();
  };
  bridge.start();
  try {
    const task = (id: string, status: string) => ({ id, title: `Задача ${id}`, agent: 'codex', domain: 'code', tier: 'standard', task: 'x', dependsOn: [], status });
    const plan = { id: 'p', role: 'agent', agent: 'claude', kind: 'plan', status: 'done', createdAt: 0, endedAt: 1000, parts: [{ type: 'text', text: 'План готов.' }], plan: [task('t1', 'running')] };
    const work = { id: 'w', role: 'agent', agent: 'codex', kind: 'task', subtitle: '1/1 · Задача t1', status: 'streaming', createdAt: Date.now(), parts: [{ type: 'tool', id: 'x', name: 'Edit', detail: 'src/a.ts', status: 'running' }] };
    conv.messages.push(plan, work);
    running = true;
    await settle();
    assert.ok(calls.some((c) => c.method === 'send' && c.text?.startsWith('✅ <b>Claude</b> · План команды')));
    const card = calls.find((c) => c.text?.startsWith('📋 <b>Задачи команды</b> · 0/1'))!;
    assert.match(card.text!, /⏳ 1\. Задача t1 — Codex/);
    const status = calls.find((c) => c.text?.startsWith('⏳ <b>Команда работает</b>'))!;
    assert.match(status.text!, /<b>Codex<\/b> — 1\/1 · Задача t1\n {3}🔧 Edit src\/a\.ts · \d+ с/);

    // The task finishes with markdown the converter nests wrongly: Telegram rejects it, the text still arrives.
    // The card is edited, the status message goes away.
    Object.assign(work, { status: 'done', endedAt: Date.now(), parts: [{ type: 'text', text: 'Готово: **a *b** c* <script>' }] });
    plan.plan[0].status = 'done';
    running = false;
    await settle();
    assert.ok(calls.some((c) => c.method === 'send' && c.text?.includes('Готово: a b c &lt;script&gt;')), calls.map((c) => c.text).join('\n'));
    assert.ok(calls.some((c) => c.method === 'edit' && c.id === card.id && c.text?.includes('✅ 1. Задача t1')));
    assert.ok(calls.some((c) => c.method === 'delete' && c.id === status.id));
  } finally {
    bridge.stop();
  }
});

/** Telegram's check, roughly: tags close in the order they opened. */
function nested(html: string): boolean {
  const stack: string[] = [];
  for (const [, close, name] of html.matchAll(/<(\/?)(\w+)[^>]*>/g)) {
    if (!close) stack.push(name);
    else if (stack.pop() !== name) return false;
  }
  return !stack.length;
}

test('telegram tabs: a name given in the window stays there; the phone keeps first-message titles and its chat list (P01S01C04)', async (testContext) => {
  const { tg, host, a, state } = await pairedHost();
  testContext.after(async () => { vscode.mock.inputBox = undefined; host.dispose(); await tg.close(); });
  const words = strings().telegram;
  const texts = () => tg.sent().map((c) => String(c.body.text));
  a.setActive(true);
  vscode.mock.inputBox = 'Desk name';
  await vscode.mock.commands.get('harness.renameTab')!();
  await until(() => state(a).history.some((h) => h.name === 'Desk name' && h.blank), 'the window lists the named blank chat');
  let before = texts().length;
  tg.say('/chats');
  await until(() => texts().slice(before).includes(words.noChats), 'the phone list has no blank chats');
  tg.say('@codex hello from the phone');
  await until(() => texts().some((x) => x.includes('<b>Codex</b>')), 'Codex answer');
  before = texts().length;
  tg.say('/status');
  const status = await until(() => texts().slice(before).find((x) => x.includes('«@codex hello from the phone»')), 'status shows the first message title');
  assert.ok(!status.includes('Desk name'));
  before = tg.sent().length;
  tg.say('/chats');
  const list = await until(() => tg.sent().slice(before).find((c) => c.body.reply_markup?.inline_keyboard), 'chat list');
  const buttons: string[] = list.body.reply_markup.inline_keyboard.flat().map((k: { text: string }) => k.text);
  assert.ok(buttons.some((k) => k.includes('@codex hello from the phone')) && !buttons.some((k) => k.includes('Desk name')));
  assert.equal(state(a).conversation.name, 'Desk name');
});

test('shared history: phone never backfills an external snapshot or an answer that arrived between polls', async () => {
  const { TelegramBridge } = await import('../host/telegram/bridge');
  const { newConversation } = await import('../core/orchestrator');
  const chat = newConversation();
  const state = { conversation: chat, externalHistory: true, agents: [], running: false } as unknown as ViewState;
  const bridge = new TelegramBridge({ chatId: OWNER, host: { state: () => state } } as any);
  const sent: string[] = [];
  bridge['push'] = (id) => { sent.push(id ?? 'opened'); };
  const add = (id: string) => chat.messages.push({
    id, role: 'user', status: 'done', createdAt: 1, parts: [{ type: 'text', text: id }],
  });
  add('from other host');
  bridge['sync']();
  add('while read only');
  bridge['sync']();
  state.externalHistory = false;
  add('already finished elsewhere');
  const remote = chat.messages.at(-1)!;
  remote.role = 'agent';
  remote.agent = 'claude';
  let renders = 0;
  const render = bridge['render'].bind(bridge);
  bridge['render'] = (row, view) => { renders++; return render(row, view); };
  bridge.imported(chat.messages.map(m => m.id), chat.id);
  add('local');
  bridge['sync']();
  assert.deepEqual(sent, ['local']);
  assert.equal(renders, 0);
});
