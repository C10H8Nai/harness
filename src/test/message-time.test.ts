// Each message shows when it was written in its top right corner, and the card of a handed-over job what goes on with it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setLooks } from '../core/appearance';
import type { ChatMessage, JobMark, JobSight, JobView, QuestionCard } from '../core/types';
import { setLocale, t } from '../i18n';
import { awayStop, joinedText, jobLines, jobLive, jobPlaces, jobState, markState } from '../webview/jobText';
import { messageTime } from '../webview/util';

test('message time: the clock for today, the date with it before today, everything in the tooltip', () => {
  setLocale('en');
  const now = new Date(2026, 11, 4, 15, 30).getTime();
  const morning = new Date(2026, 11, 4, 9, 5, 42).getTime();
  const clock = new Date(morning).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
  assert.deepEqual(messageTime(morning, now), { short: clock, full: new Date(morning).toLocaleString('en-US') });
  assert.ok(!messageTime(morning, now).short.includes('12/4'));
  const yesterday = new Date(2026, 11, 3, 23, 59).getTime();
  assert.match(messageTime(yesterday, now).short, /^12\/3 /);
});

setLooks({ codex: { name: 'GPT' } });
const view = (state: JobSight, v: Partial<JobView> = {}): JobView => ({ state, actions: [], ...v });
const mark = (m: Partial<JobMark> = {}): JobMark => ({ id: 'j', number: 1, name: 'Login', what: 'job', kind: 'work', task: 'x', ...m });
const clock = (h: number, m: number) => new Date().setHours(h, m, 0, 0);
const failed = (who = 'codex', text?: string) => ({ who, why: 'exit' as const, text });
const dry = { who: 'codex', why: 'quota' as const, idle: true as const };

test('direct question: distinguish a live answer from an assignment and give the reason only once', () => {
  const v = { who: 'claude' };
  for (const [locale, answering, answered, missing] of [
    ['en', 'Claude in #2 is answering', 'Claude in #2 answered', 'No answer from Claude in #2'],
    ['ru', 'Claude в #2 отвечает', 'Claude в #2: ответ получен', 'Ответа нет от Claude в #2'],
    ['zh-tw', '#2 的 Claude 正在回答', '#2 的 Claude 回答了', '沒問到 #2 的 Claude'],
  ] as const) {
    setLocale(locale);
    assert.equal(jobState(2, view('started', v), 'ask'), answering);
    assert.equal(jobState(2, view('done', v), 'ask'), answered);
    assert.equal(jobState(2, view('gaveup', v), 'ask'), missing);
    for (const state of ['quiet', 'quota', 'queued'] as const)
      assert.match(jobState(2, view(state, v), 'ask'), /Claude/);
    assert.match(markState(mark({ kind: 'ask' }), view('done', v), 'last'), /#1/);
  }
  assert.equal(t().job.title.ask('Claude').join('#2 資料表改版'), 'Claude 問 #2 資料表改版');
  assert.equal(t().job.arrived.ask.join('#1 登入驗證'), '#1 登入驗證 問');
  assert.deepEqual(jobLines(2, view('gaveup', { fails: [failed('claude', 'unknown')], text: 'unknown' }), 'ask'), ['unknown']);
});

test('hand over: what the sender’s card says, word for word', () => {
  setLocale('zh-tw');
  const both = { who: 'codex', here: 'claude', run: 1, limit: 3 }, team = { who: 'claude', team: true as const, run: 1 };
  const again = { ...both, run: 2 }, at = clock(14, 32), until = clock(15, 0);
  const says: [JobSight, Partial<JobView>, string][] = [
    ['draft', { at }, ''], ['sent', { at }, ''],
    ['queued', {}, '#2 收到了，這一輪做完就開始'], ['queued', { who: 'gemini' }, '#2 收到了，這一輪做完就由 Gemini 開始'],
    ['behind', {}, '#2 收到了，先做完你在那邊排好的訊息'], ['team', {}, '#2 收到了，團隊做完就開始'], ['yourturn', {}, '#2 在等你回答別的事，這件排在後面'],
    ['started', { ...both, at }, '#2 的 GPT 開始做了 · 14:32'], ['started', team, '#2 的團隊開始做了，組長是 Claude'],
    ['quiet', { ...again, at }, '#2 沒開著，GPT 在背景做（第 2／3 次）· 14:32'], ['opened', again, '#2 的 GPT 正在做（第 2／3 次），你打開了那一頁'],
    ['switched', { ...again, who: 'gemini', before: 'codex' }, '#2 的 GPT 額度用完了，換 Gemini 接著做（第 2／3 次）'],
    ['quiet', both, '#2 沒開著，GPT 在背景做'], ['quiet', team, '#2 沒開著，團隊在背景做，組長是 Claude'],
    ['opened', { ...both, at }, '#2 的 GPT 正在做，你打開了那一頁'],
    ['again', { ...again, at }, '#2 的 GPT 再做一次（第 2／3 次）· 14:32'],
    ['resumed', again, '#2 的 GPT 接著做（第 2／3 次）'], ['resumed', { ...again, ask: { text: '?', answer: '!' } }, '#2 的 GPT 接著做'],
    ['switched', { ...both, who: 'gemini', before: 'codex' }, '#2 的 GPT 額度用完了，換 Gemini 接著做'],
    ['asks', both, '#2 的 GPT 有問題，這邊的 Claude 在回答'], ['asking', both, '#2 的 GPT 先做其他部分'],
    ['needsyou', both, '#2 的 GPT 有一題要你本人回答'], ['needsyou', { ...both, peer: 4, remote: true }, '#2 的 GPT 有一題要你本人回答，在開著 #4 的視窗'],
    ['done', both, '#2 的 GPT 做完了'], ['done', again, '#2 的 GPT 做完了（第 2 次成功）'], ['done', team, '#2 的團隊做完了'],
    ['unsaved', both, '#2 的 GPT 說做完了，紀錄沒有存下來，這邊的 Claude 在核對'], ['silent', both, '#2 的 GPT 這輪結束了，沒有交付，這邊的 Claude 在核對'],
    ['blocked', both, '#2 的 GPT 沒做完，這邊的 Claude 在處理'],
    ['failed', { ...both, fails: [failed()] }, '#2 的 GPT 失敗了，這邊的 Claude 在處理'], ['failed', { ...again, fails: [failed(), failed()] }, '#2 的 GPT 又失敗了，這邊的 Claude 在處理'],
    ['failed', { here: 'claude', fails: [dry] }, '#2 的額度用完了，這邊的 Claude 在處理'], ['failed', { ...again, fails: [failed(), dry] }, '#2 的 GPT 額度用完了，這邊的 Claude 在處理'],
    ['taking', again, '這邊的 Claude 接手（第 2／3 次）'], ['taking', { ...again, run: 3 }, '這邊的 Claude 接手（第 3／3 次，最後一次）'],
    ['tookdone', { ...again, run: 3 }, '這邊的 Claude 做完了（第 3 次成功）'], ['tookdone', both, '這邊的 Claude 做完了'],
    ['gaveup', { ...again, run: 3 }, '試了 3 次，沒做完'], ['gaveup', both, '試了 1 次，沒做完'],
    ['quota', { at, until }, '#2 的額度用完了，15:00 自動開始'], ['quota', { who: 'codex', until }, '#2 的 GPT 額度用完了，15:00 自動開始'],
    ['quota', { ...both, both: true, until }, '兩邊的額度都用完了，15:00 自動繼續'], ['quota', { ...both, both: true }, '兩邊的額度都用完了，恢復後自動繼續'],
    ['yours', both, '你在 #2 處理，這邊等結果'], ['proposed', both, '第 1 次提議，等 #2 的 GPT 回覆'], ['counter', both, '#2 的 GPT 有別的排法'],
    ['agreed', both, '#2 的 GPT 同意了，這邊在定案'],
    ['settled', { ...both, settled: 'theirs' }, '照 #2 的排法定案，正在改檔'], ['settled', { ...both, settled: 'agreed' }, '#2 的 GPT 同意了，正在改檔'],
    ['settled', { ...both, settled: 'ours' }, '沒談攏，由這邊定案，正在改檔'],
    ['bothdone', both, '兩邊都改好了'], ['halfdone', both, '#2 的 GPT 改好了，這邊的 Claude 沒做完'],
    ['stopping', { ...both, at }, '正在停下 #2…'], ['stopping', { ...both, side: 'here' }, '正在停下這邊的 Claude…'], ['nostop', both, '#2 的視窗沒有回應，還沒停下'],
    ['stopped', both, '已停下，不會再重試。已經改的檔案還在'], ['stoppedthere', { ...both, at }, '你停掉了 #2，不會再重試 · 14:32'],
    ['withdrawn', { at }, '已收回，#2 沒有開始'], ['unwatched', { ...both, at }, '不等 #2 回報了'], ['declined', { at }, '沒有送出'],
    ['old', { here: 'claude' }, '#2 的視窗還沒更新，改由這邊做'], ['old', {}, '#2 的視窗還沒更新，沒有開始'],
    ['mute', { here: 'claude' }, '#2 沒有回應，改由這邊做'], ['mute', {}, '#2 沒有回應，沒有開始'], ['busyyou', { here: 'claude' }, '#2 在等你回答別的事，改由這邊做'],
    ['notsaved', {}, '這一頁沒有存下來，沒有送給 #2'], ['absent', {}, '現在傳不到 #2'],
    ['paused', { stage: 'queued' }, '重開過，停在 #2 還沒開始。說「繼續」就接著做'], ['paused', { stage: 'half' }, '重開過，停在 #2 做到一半。說「繼續」就接著做'],
    ['paused', { stage: 'done' }, '重開過，停在 #2 做完、這邊還沒接手。說「繼續」就接著做'], ['paused', { stage: 'here' }, '重開過，停在這邊接手到一半。說「繼續」就接著做'],
  ];
  for (const [state, v, text] of says) assert.equal(jobState(2, view(state, v)), text, state);
  assert.equal(jobState(2, view('draft', { later: true })), '排好了，這邊做完就交給 #2');
  assert.equal(jobState(2, view('declined', { later: true })), '已取消，#2 沒有開始');
  assert.equal(jobState(2, view('gaveup', { later: true })), '這邊沒做完，#2 沒有開始');
  const codes = Object.keys(t().job.from) as JobSight[];
  assert.deepEqual(codes.filter((code) => !says.some(([state]) => state === code)), [], 'no code is left out of the table');

  // Every language has a line for every code, and no word of it is a value that isn't there.
  for (const locale of ['en', 'ru', 'zh-tw'] as const) {
    setLocale(locale);
    for (const code of ['draft','declined','gaveup','stopped'] as const) assert.match(jobState(2, view(code, { later: true })), /#2/);
    assert.doesNotMatch(jobState(2, view('proposed')), / {2}/, 'nobody is named before somebody has it');
    // Out of quota before it began: nothing failed, and there is nobody to name.
    assert.equal(jobState(2, view('failed', { here: 'claude', fails: [dry] })), { en: '#2 is out of quota. Claude here is on it',
      ru: '#2: лимит исчерпан, разбирается Claude (здесь)', 'zh-tw': '#2 的額度用完了，這邊的 Claude 在處理' }[locale]);
    assert.match(jobState(2, view('failed', { ...both, fails: [dry] })), /GPT/, 'the one he named');
    for (const code of ['again', 'quiet', 'opened', 'switched'] as const) assert.match(jobState(2, view(code, again)), /2\D+3/, `${locale} ${code}`);
    for (const code of codes) for (const v of [{}, both, { ...both, ...again, until }]) {
      const line = jobState(2, view(code, v));
      assert.equal(!line, code === 'draft' || code === 'sent', `${locale} ${code}`);
      assert.doesNotMatch(line + markState(mark(), view(code, v), 'last'), /undefined|null|NaN|\[object/, `${locale} ${code}`);
    }
  }
});

test('hand over: what the receiver’s message says, and what the card lists', () => {
  setLocale('zh-tw');
  const both = { who: 'codex', here: 'claude', run: 1, limit: 3 }, again = { ...both, run: 2, fails: [failed()] };
  const says: [Partial<JobMark>, JobSight, Partial<JobView>, string][] = [
    [{}, 'started', both, '做完交給 #1'], [{}, 'quiet', both, '做完交給 #1'], [{ what: 'again' }, 'again', again, '第 2／3 次，做完交給 #1'],
    [{ kind: 'result' }, 'started', both, '不重做，只交成果'], [{}, 'started', { ...both, unwatched: true }, '做完不用回報'],
    [{}, 'done', { ...both, unwatched: true, at: clock(14, 39) }, '做完不用回報'],
    [{ what: 'proposal', kind: 'settle' }, 'proposed', both, '提議，還沒定案'], [{}, 'asks', both, '等 #1 回答'], [{ what: 'answer' }, 'started', both, '接著做'],
    [{}, 'done', { ...both, at: clock(14, 39) }, '已交付給 #1 · 14:39'], [{}, 'failed', again, '失敗了，#1 在處理'],
    [{}, 'failed', { ...again, fails: [failed(), failed()] }, '又失敗了，#1 在處理'], [{}, 'failed', { ...both, fails: [dry] }, '額度用完了，#1 在處理'], [{}, 'taking', again, '改由 #1 的 Claude 做'], [{}, 'tookdone', again, '#1 的 Claude 做完了'],
    [{}, 'gaveup', { ...again, run: 3 }, '試了 3 次，沒做完'], [{}, 'yours', both, '照你說的做，做完交給 #1'], [{}, 'quota', { until: clock(15, 0) }, '額度用完了，15:00 自動開始'], [{}, 'quota', { ...both, until: clock(15, 0) }, '額度用完了，15:00 自動繼續'],
    [{}, 'gaveup', { ...both, run: 0 }, '沒做完'],
    [{}, 'resumed', again, '接著做'], [{}, 'stopping', both, '#1 要停下這件'], [{}, 'stopped', both, '已停下'], [{}, 'stoppedthere', both, '你停掉了，不會再重試'],
  ];
  for (const [m, state, v, text] of says) assert.equal(markState(mark(m), view(state, v), 'last'), text, state);
  // The codes the receiver's table names. Each language is looked at on its own: an empty line would leave him without a word.
  const codes: JobSight[] = ['queued', 'started', 'proposed', 'asks', 'done', 'failed', 'taking', 'tookdone', 'gaveup', 'yours', 'quota', 'resumed', 'stopping', 'stopped', 'stoppedthere'];
  for (const locale of ['en', 'ru', 'zh-tw'] as const) {
    setLocale(locale);
    for (const code of codes) for (const v of [both, { who: 'codex', here: 'claude', run: 2 }]) {
      const line = markState(mark(), view(code, v), 'last');
      assert.ok(line.trim(), `${locale} ${code}`);
      // The record of another version may not say how many attempts there are: the count is then left out.
      assert.doesNotMatch(line + jobState(2, view(code, v)), /undefined/, `${locale} ${code}`);
    }
    assert.ok(markState(mark(), undefined, 'again').trim(), locale);
  }
  assert.equal(jobState(2, view('later' as JobSight)) + markState(mark(), view('later' as JobSight), 'last'), '', 'a code of a newer version');

  // Only the last message of a job follows it. One handed over again says so, whatever it was left at.
  const row = (id: string, m?: Partial<JobMark>) => ({ id, role: 'user', job: m && mark(m) }) as ChatMessage;
  const places = jobPlaces([row('a'), row('b', {}), row('c', { id: 'other' }), row('d', { what: 'again' }), row('e', { what: 'answer' })]);
  assert.deepEqual([...places].sort(), [['b', 'again'], ['c', 'last'], ['d', 'past'], ['e', 'last']]);
  const answered = jobPlaces([row('a', {}), row('b', { what: 'answer' }), row('c', { id: 'other' }), row('d', { what: 'again' })]);
  assert.deepEqual([...answered].sort(), [['a', 'again'], ['b', 'again'], ['c', 'last'], ['d', 'last']]);
  assert.equal(markState(mark(), view('failed', both), 'again'), '失敗了，已經再做');

  const fails = [failed('codex', '跑測試時中斷（代碼 1）'), failed('codex', ''), { ...failed('claude'), here: true as const }];
  const why = ['第 1 次（#2 的 GPT）：跑測試時中斷（代碼 1）', '第 2 次（#2 的 GPT）：執行中斷', '第 3 次（這邊的 Claude）：執行中斷'];
  assert.deepEqual(jobLines(2, view('gaveup', { fails, text: undefined }), 'work'), why);
  assert.deepEqual(jobLines(2, view('failed', { fails: fails.slice(0, 1), text: fails[0].text }), 'work'), why.slice(0, 1), 'the reason is listed once');
  assert.deepEqual(jobLines(2, view('done', { fails, text: '加好了' }), 'work'), ['加好了'], 'a result outdoes the attempts before it');
  assert.deepEqual(jobLines(2, view('unwatched', { fails: fails.slice(0, 1), text: '加好了' }), 'work'), ['加好了']);
  assert.deepEqual(jobLines(2, view('unwatched', { fails: fails.slice(0, 1), text: fails[0].text }), 'work'), why.slice(0, 1));
  assert.deepEqual(jobLines(2, view('counter', { text: '我先' }), 'settle'), ['#2：我先']);
  assert.deepEqual(jobLines(2, view('tookdone', { text: '我接手了' }), 'settle'), ['我接手了']);
  assert.deepEqual(jobLines(2, view('gaveup', { side: 'here', text: '我接手了' }), 'settle'), ['我接手了']);
  assert.deepEqual(jobLines(2, view('stopping', { side: 'here', text: '我先' }), 'settle'), ['#2：我先'], 'whose run stops is not whose words these are');
  assert.deepEqual(jobLines(2, view('asking', { ask: { text: '可以是空值嗎？', answer: '可以' } }), 'work'), ['#2 問：可以是空值嗎？', '回答：可以']);
  const asked = { text: '可以是空值嗎？', answer: '可以' };
  assert.deepEqual(jobLines(2, view('needsyou', { ask: asked, actions: ['open'] }), 'work'), [], 'not the question he is to answer');
  const quota = [failed('codex', '中斷'), { who: 'codex', why: 'quota' as const }];
  assert.deepEqual(jobLines(2, view('quota', { fails: quota, actions: ['stop'] }), 'work'), ['第 1 次（#2 的 GPT）：中斷'], 'the state says it already');
  assert.deepEqual(jobLines(2, view('gaveup', { fails: quota }), 'work')[1], '第 2 次（#2 的 GPT）：額度用完了', 'every counted attempt is listed in the end');
  // Out of quota before doing anything is no attempt: it is listed without a number, and the next one counts as the first.
  const idle = [{ who: 'codex', why: 'quota' as const, idle: true as const }, failed('claude', '中斷')];
  assert.deepEqual(jobLines(2, view('gaveup', { fails: idle }), 'work'), ['#2 的 GPT：額度用完了', '第 1 次（#2 的 Claude）：中斷']);
  assert.equal(jobState(2, view('gaveup', { run: 0, fails: idle.slice(0, 1) })), '沒做完');
  assert.equal(jobState(2, view('failed', { who: 'claude', here: 'claude', run: 1, fails: idle })), '#2 的 Claude 失敗了，這邊的 Claude 在處理');
  assert.deepEqual([view('started', { actions: ['stop'] }), view('stopping'), view('done'), view('unwatched')].map(jobLive), [true, true, false, false]);
});

test('hand over: his words taken into a job under way, and a job another window runs', async () => {
  const says = { en: ['Already on it', 'Claude in #1 is on it'], ru: ['Уже выполняется', 'Этим занят Claude (#1)'], 'zh-tw': ['已經在做了', '#1 的 Claude 正在做'] };
  const where = { en: ['Answer it in the window with #4', 'Answer it in the other window'], ru: ['Ответьте в окне с #4', 'Ответьте в другом окне'], 'zh-tw': ['到開著 #4 的視窗回答', '到另一個視窗回答'] };
  for (const locale of ['en', 'ru', 'zh-tw'] as const) {
    setLocale(locale);
    assert.deepEqual([joinedText({ number: 1 }), joinedText({ number: 1, who: 'claude' })], says[locale]);
    assert.deepEqual([t().question.elsewhere(4), t().question.elsewhere()], where[locale]);
  }
  // Only what runs for the job is stopped, and being stopped goes by the job that came here, not one this chat handed on.
  const messages = [
    { id: 'm', role: 'user', job: mark() }, { id: 'a', role: 'agent', status: 'streaming', jobRun: { id: 'j', role: 'do' } },
    { id: 'b', role: 'agent', status: 'streaming' }, { id: 'c', role: 'agent', status: 'done', jobRun: { id: 'j', role: 'do' } },
  ] as ChatMessage[];
  assert.deepEqual(awayStop(messages, { j: view('started'), other: view('stopping') }), { runs: ['a'], stopping: false });
  assert.deepEqual(awayStop(messages, { j: view('stopping') }), { runs: ['a'], stopping: true });
  assert.deepEqual(awayStop(messages), { runs: ['a'], stopping: false });

  // From the watching window he answers what is asked of him. What members ask each other, and a secret, the host takes only there.
  Object.assign(globalThis, { acquireVsCodeApi: () => ({ postMessage() {}, getState() {}, setState() {} }) });
  const [{ createElement }, { renderToStaticMarkup }, { QuestionForm }] = await Promise.all([
    import('react'), import('react-dom/server'), import('../webview/components/QuestionForm')]);
  const card = (c: Partial<QuestionCard> = {}, secret = false): QuestionCard => ({ id: 'q', status: 'waiting', ...c,
    questions: [{ id: 'q', prompt: 'Which?', options: [{ id: '1', label: 'A' }], multiple: false, allowOther: true, secret }] });
  const controls = (c: QuestionCard, away?: { peer?: number }) => {
    const html = renderToStaticMarkup(createElement(QuestionForm, { card: c, away, from: 'codex' }));
    return [html.match(/<(?:input|button)/g)?.length ?? 0, html.includes(t().question.elsewhere(4))];
  };
  const peer = card({ member: { target: 'claude' } as QuestionCard['member'] });
  assert.deepEqual([card(), peer, card({}, true)].map((c) => controls(c, { peer: 4 })), [[4, false], [0, false], [0, true]]);
  assert.deepEqual([card(), peer, card({}, true)].map((c) => controls(c)), [[4, false], [4, false], [4, false]], 'where it runs, each can be answered');
});
