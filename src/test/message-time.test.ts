// Each message shows when it was written in its top right corner.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setLocale } from '../i18n';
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
