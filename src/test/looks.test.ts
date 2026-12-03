// The CEO's names, colors and pictures for the agents: @mentions, name checks, prompts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { agentName, agentTitle, cleanLook, initials, nameProblem, setLooks } from '../core/appearance';
import { handoffMentions, parseMentions, teamBrief } from '../core/orchestrator';
import { setLocale } from '../i18n';

setLocale('en');

test('looks: a renamed agent is called by its new names; the built-in ones keep working', () => {
  setLooks({ codex: { name: '栞', aliases: ['Shiori'] } });
  try {
    assert.deepEqual(parseMentions('@栞 妳覺得呢'), { agents: ['codex'], all: false });
    // CJK has no spaces: the name runs into the next words, or follows them.
    assert.deepEqual(parseMentions('@栞妳覺得呢'), { agents: ['codex'], all: false });
    assert.deepEqual(parseMentions('麻煩@栞看一下'), { agents: ['codex'], all: false });
    assert.deepEqual(parseMentions('@shiori, @Claude說得對嗎'), { agents: ['claude', 'codex'], all: false });
    assert.deepEqual(parseMentions('@codex'), { agents: ['codex'], all: false });
    // A Latin word that only starts with a name, and e-mail addresses, address no one.
    assert.deepEqual(parseMentions('@claudette admin@example.local'), { agents: [], all: false });
    assert.deepEqual(handoffMentions('交給妳了，@栞。\n> @gemini 引用不算'), { agents: ['codex'], all: false });
  } finally {
    setLooks({});
  }
  assert.deepEqual(parseMentions('@栞'), { agents: [], all: false });
});

test('looks: names must work as @names and not call someone else', () => {
  const looks = { codex: { name: '栞' } };
  assert.equal(nameProblem('gemini', '小雙', looks), undefined);
  assert.deepEqual(nameProblem('gemini', 'a b', looks), { kind: 'chars' });
  assert.deepEqual(nameProblem('gemini', 'x'.repeat(21), looks), { kind: 'long' });
  assert.deepEqual(nameProblem('gemini', 'Claude', looks), { kind: 'taken', by: 'claude' });
  assert.deepEqual(nameProblem('gemini', '栞', looks), { kind: 'taken', by: 'codex' });
  assert.deepEqual(nameProblem('gemini', 'ALL', looks), { kind: 'taken', by: 'all' });
  // An agent's own names don't block it.
  assert.equal(nameProblem('codex', '栞', looks), undefined);
  assert.equal(nameProblem('codex', 'Codex', looks), undefined);
});

test('looks: what the webview sends is cleaned before it is kept', () => {
  const others = { claude: { name: '玲奈' } };
  assert.deepEqual(
    cleanLook('codex', { name: ' 栞 ', aliases: ['Shiori', 'shiori', '玲奈', 'two words', '栞', ' Sh '], color: '#10A37F', avatar: '../../x' }, others),
    { name: '栞', aliases: ['Shiori', 'Sh'], color: '#10a37f' },
  );
  // The CLI's own name isn't a rename; a bad color is dropped.
  assert.deepEqual(cleanLook('codex', { name: 'Codex', color: 'red' }, others), {});
});

test('looks: the chat and the prompts use the new name, and say who is behind it', () => {
  setLooks({ codex: { name: '栞' }, gemini: { name: 'Nova' } });
  try {
    assert.equal(agentName('codex'), '栞');
    assert.equal(agentTitle('codex'), '栞 (Codex)');
    assert.equal(agentTitle('claude'), 'Claude');
    assert.equal(initials('codex', 'Cx'), '栞');
    assert.equal(initials('gemini', 'Gm'), 'No');
    assert.equal(initials('claude', 'Cl'), 'Cl');
    const brief = teamBrief('codex', '/tmp/p');
    assert.match(brief, /You are 栞 \(Codex\)/);
    assert.match(brief, /Your colleagues: Claude, Nova \(Gemini\)/);
  } finally {
    setLooks({});
  }
});
