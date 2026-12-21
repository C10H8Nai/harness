import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ATTACH_DIR, imagePreview, onAgentsHost, pickedImage, previewPath, promptPath, saveAttachment } from '../core/attach';
import { MediaPlayback, playback, rememberVolume, startVolume, volumeKey, type MediaLook, type MediaSource, type Probe, type Volumes } from '../core/media';
import { fileLink, splitAttachments } from '../core/paths';
import { pinMedia, replyImages } from '../webview/replyImages';
import type { ChatMessage } from '../core/types';

test('attachments: files on disk are named by path, files that arrive as bytes are saved inside the project', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'harness-attach-'));
  assert.equal(promptPath(join(cwd, 'src', 'app.ts'), cwd), 'src/app.ts');
  const outside = join(dirname(cwd), 'elsewhere.png');
  assert.equal(promptPath(outside, cwd), outside);

  const now = new Date('2026-12-02T03:04:05Z');
  const file = saveAttachment(cwd, '../../evil name?.png', Buffer.from('png'), now)!;
  assert.equal(promptPath(file, cwd), '.harness/attachments/20261202030405-evil_name_.png', 'the name cannot leave the attachments folder');
  assert.equal(readFileSync(file, 'utf8'), 'png');
  assert.equal(readFileSync(join(cwd, ATTACH_DIR, '.gitignore'), 'utf8'), '*\n', 'the folder stays out of git status');

  const again = saveAttachment(cwd, 'evil name?.png', Buffer.from('other'), now)!;
  assert.notEqual(again, file, 'a file with the same name and time does not overwrite the first');
  assert.equal(readFileSync(file, 'utf8'), 'png');
  assert.equal(saveAttachment(cwd, 'empty.png', Buffer.alloc(0), now), undefined);

  // The chat shows attached images as pictures: the lines that only carry them leave the text.
  const shot = promptPath(file, cwd);
  assert.deepEqual(splitAttachments(`look at this\n\n\`${shot}\`\n\`notes.md\`\n\`C:\\Pics\\My Shot.JPG\`\n`), {
    text: `look at this\n\n\`${shot}\`\n\`notes.md\``,
    images: [shot, 'C:\\Pics\\My Shot.JPG'],
    media: [],
  });
  assert.deepEqual(splitAttachments(`\`${shot}\``), { text: '', images: [shot], media: [] }, 'a message of one picture');
  assert.deepEqual(splitAttachments('run `npm test` in `src/app.ts`'), { text: 'run `npm test` in `src/app.ts`', images: [], media: [] });
  // Media too, and as a path is pasted: in quotes or on a line of its own. Other quoted words stay words.
  assert.deepEqual(splitAttachments('"H:\\歌 曲\\a.flac" and "b.mp3"\n  D:\\v\\c d.mkv\nsee /tmp/e.mp4\n`f.webm`'), {
    text: '"H:\\歌 曲\\a.flac" and "b.mp3"\n  D:\\v\\c d.mkv\nsee /tmp/e.mp4',
    images: [],
    media: ['H:\\歌 曲\\a.flac', 'D:\\v\\c d.mkv', 'f.webm'],
  });

  writeFileSync(join(cwd, 'pixel.png'), Buffer.from('fake image'));
  assert.equal(await imagePreview('pixel.png', cwd), `data:image/png;base64,${Buffer.from('fake image').toString('base64')}`, 'a path from the project root');
  assert.equal((await imagePreview(join(cwd, 'pixel.png'), cwd))?.slice(0, 22), 'data:image/png;base64,');
  assert.equal(await imagePreview('missing.png', cwd), undefined);
  writeFileSync(join(cwd, 'notes.txt'), 'text');
  assert.equal(await imagePreview('notes.txt', cwd), undefined, 'a file that is not an image');

  // Dragged files, by the scheme the webview reports and whether the window is a remote one.
  assert.ok(onAgentsHost('file', false), 'a local window');
  assert.ok(!onAgentsHost('vscode-remote', false));
  assert.ok(onAgentsHost('vscode-remote', true), 'a remote window: the files of the host the agents run on');
  assert.ok(!onAgentsHost('file', true), 'a remote window: a file of the machine in front of the CEO');
  assert.ok(!onAgentsHost('https', false));
});

test('a picture picked from a reply: named in place inside the project, copied in from outside it', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'harness-pick-'));
  writeFileSync(join(cwd, '圖 1.png'), 'inside');
  assert.equal(await pickedImage('./圖 1.png', cwd), '圖 1.png');
  assert.equal(await pickedImage(join(cwd, '圖 1.png'), cwd), '圖 1.png');

  const drawn = join(mkdtempSync(join(tmpdir(), 'harness-drawn-')), 'ig 1.png');
  writeFileSync(drawn, 'first');
  utimesSync(drawn, 0, new Date('2026-12-16T03:04:05.678Z'));
  const copy = await pickedImage(drawn, cwd);
  assert.equal(copy, '.harness/attachments/20261216030405678-ig_1.png');
  assert.equal(await pickedImage(drawn.replace(/\\/g, '/'), cwd), copy, 'picked again, the same copy');
  assert.deepEqual(readdirSync(join(cwd, ATTACH_DIR)).sort(), ['.gitignore', '20261216030405678-ig_1.png']);

  writeFileSync(drawn, 'redrawn');
  utimesSync(drawn, 0, new Date('2026-12-16T04:00:00Z'));
  const second = (await pickedImage(drawn, cwd))!;
  assert.equal(readFileSync(join(cwd, second), 'utf8'), 'redrawn');
  assert.equal(readFileSync(join(cwd, copy!), 'utf8'), 'first', 'an earlier message keeps the picture it was sent with');

  const twin = join(mkdtempSync(join(tmpdir(), 'harness-drawn-')), 'ig 1.png');
  writeFileSync(twin, 'another picture');
  utimesSync(twin, 0, new Date('2026-12-16T04:00:00Z'));
  const other = (await pickedImage(twin, cwd))!;
  assert.equal(other, '.harness/attachments/20261216040000000-2-ig_1.png');
  assert.equal(readFileSync(join(cwd, other), 'utf8'), 'another picture', 'the same name and time in another folder');
  assert.equal(await pickedImage(twin, cwd), other);

  writeFileSync(join(cwd, second), 'edited by a colleague');
  const original = (await pickedImage(drawn, cwd))!;
  assert.equal(readFileSync(join(cwd, original), 'utf8'), 'redrawn', 'the original, not the copy a colleague worked on');
  assert.equal(readFileSync(join(cwd, second), 'utf8'), 'edited by a colleague');

  assert.equal(await pickedImage('gone.png', cwd), undefined);
  assert.equal(await pickedImage(join(dirname(drawn), 'gone.png'), cwd), undefined);
  assert.equal(await pickedImage('//server/share/a.png', cwd), undefined, 'a share is not contacted');
});

test('reply images: use Markdown destinations, skip fenced examples and URLs, and keep each last mention in place', () => {
  const m: ChatMessage = {
    id: 'r', role: 'agent', status: 'done', createdAt: 0,
    parts: [
      { type: 'text', text: '`./old.png` [still](<作品/圖 1.jpg>) [site](https://example.org/a.png)' },
      { type: 'tool', id: 't', name: 'draw', status: 'ok' },
      { type: 'text', text: '![圖](old.png) [圖二](b%20c.webp) `C:\\art\\新 圖.GIF` `https://example.org/b.png`\n\n~~~\n![no](fake.png) `skip.bmp`\n~~~\n\n    [no](example.jpg)' },
    ],
  };
  assert.deepEqual([...replyImages(m)], [[0, ['作品/圖 1.jpg']], [2, ['old.png', 'b c.webp', 'C:/art/新 圖.GIF']]]);
  assert.equal(fileLink('C:%5Cpics%5C%E5%9C%96.png'), 'C:\\pics\\圖.png');
  assert.equal(fileLink('docs/a%20b.md#L12'), 'docs/a b.md:12');
  assert.equal(fileLink('command:thing.png'), undefined);
  assert.equal(fileLink('https://example.org/foo.jpg'), undefined);
});

test('reply images: a stream exposes only finished parts, including a question waiting for an answer', () => {
  const m: ChatMessage = {
    id: 'r', role: 'agent', status: 'streaming', createdAt: 0,
    parts: [{ type: 'text', text: '`a.png`' }, { type: 'text', text: '[b](b.png)' }],
  };
  assert.deepEqual([...replyImages(m)], [[0, ['a.png']]]);
  const both = [[0, ['a.png']], [1, ['b.png']]];
  assert.deepEqual([...replyImages({ ...m, questions: [{ id: 'q', status: 'waiting', questions: [] }] })], both);
  assert.deepEqual([...replyImages({ ...m, questionCuts: [{ at: 2, order: 1, after: 'q', steers: 0 }] })], both);
  assert.deepEqual([...replyImages({ ...m, status: 'done' })], both);
});

test('reply media: a player follows the last mention until it has played', () => {
  const m: ChatMessage = {
    id: 'media', role: 'agent', status: 'done', createdAt: 0,
    parts: [{ type: 'text', text: '`cut.mp4` `a.png` `app.ts`' }, { type: 'text', text: '[cut](cut.mp4) [a](a.png)' }],
  };
  assert.deepEqual([...replyImages(m)], [[1, ['cut.mp4', 'a.png']]]);
  pinMedia('media', 'cut.mp4', 0);
  assert.deepEqual([...replyImages(m)], [[0, ['cut.mp4']], [1, ['a.png']]]);
});

test('media: play the file itself only when VS Code decodes it, and stream what takes long to convert', () => {
  const probe = (format: string, video: string, audio: string, duration = 10, size = 1, width = 1920, height = 1080): Probe => ({
    format, duration, size,
    ...(video && { video: { index: 0, codec: video, width, height } }),
    ...(audio && { audio: { index: 1, codec: audio } }),
  });
  const mp4 = 'mov,mp4,m4a,3gp,3g2,mj2';
  for (const p of [probe(mp4, 'h264', 'mp3'), probe(mp4, 'h264', ''), probe('wav', '', 'pcm_s24le'), probe('mp3', '', 'mp3', 9e9), probe('ogg', '', 'vorbis')]) {
    assert.equal(playback(p), 'direct');
  }
  for (const p of [probe(mp4, 'h264', 'aac', 600), probe(mp4, 'hevc', '', 60), probe(mp4, 'hevc', '', 15, 1, 3840, 2160), probe('matroska,webm', 'vp9', 'opus', 0), probe('ogg', '', 'opus')]) {
    assert.equal(playback(p), 'whole');
  }
  for (const p of [probe('matroska,webm', 'h264', 'aac', 601), probe(mp4, 'av1', '', 61), probe(mp4, 'av1', '', 16, 1, 3840, 2160), probe(mp4, 'h264', 'aac', 60, 600e6)]) assert.equal(playback(p), 'live');
  assert.equal(playback(probe(mp4, 'h264', 'mp3'), true), 'whole', 'a file that failed to play as it is');
});

test('media: an address serves one version of one file, in ranges, until its player lets go; plain formats need no ffmpeg', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'harness-play-'));
  const file = join(cwd, 'a.wav');
  writeFileSync(file, '0123456789');
  const media = new MediaPlayback(() => join(cwd, 'none', 'ffmpeg.exe'), { info: () => {}, error: () => {} });
  const panel = {};
  try {
    const look = (await media.look(file)) as MediaLook;
    assert.deepEqual([look.video, look.maybeSilent], [false, undefined]);
    const ask = { at: 3, stamp: look.stamp };
    const first = (await media.open(panel, 1, file, ask)) as MediaSource;
    assert.equal(first.live, false);
    const part = await fetch(first.url, { headers: { Range: 'bytes=2-4' } });
    assert.deepEqual([part.status, part.headers.get('content-range'), await part.text()], [206, 'bytes 2-4/10', '234']);
    assert.equal(await (await fetch(first.url, { headers: { Range: 'bytes=7-' } })).text(), '789');
    assert.equal((await fetch(first.url, { headers: { Range: 'bytes=10-' } })).status, 416);
    assert.equal((await fetch(new URL('/a.wav', first.url))).status, 404);
    assert.equal(await media.open(panel, 2, file, { ...ask, held: true }), 'same');

    writeFileSync(file, 'a new version');
    assert.equal((await fetch(first.url)).status, 404, 'parts of two versions are not mixed');
    const second = (await media.open(panel, 3, file, { ...ask, held: true })) as MediaSource;
    assert.notEqual(second.stamp, look.stamp);
    assert.equal(await (await fetch(second.url)).text(), 'a new version');
    const other = (await media.open({}, 4, file, ask)) as MediaSource;
    media.close(panel, 3);
    assert.equal((await fetch(second.url)).status, 404);
    media.close(panel);
    assert.equal((await fetch(other.url)).status, 200, 'another panel goes on');

    writeFileSync(join(cwd, 'b.webm'), 'x');
    assert.equal(await media.look(join(cwd, 'b.webm')), 'ffmpeg');
    assert.equal(await media.open(panel, 5, join(cwd, 'gone.mp4'), ask), 'missing');
    // Without ffmpeg only the index of a film tells whether silence is a fault.
    const box = (name: string, body: string) => Buffer.concat([Buffer.from([0, 0, 0, 8 + body.length]), Buffer.from(name + body)]);
    for (const [name, track] of [['sound.mp4', 'soun'], ['silent.mp4', 'vide']]) {
      writeFileSync(join(cwd, name), Buffer.concat([box('ftyp', 'isom'), box('mdat', 'soun'), box('moov', `hdlr${track}`)]));
      assert.equal(!!((await media.look(join(cwd, name))) as MediaLook).maybeSilent, track === 'soun', name);
    }
  } finally {
    media.dispose();
  }
});

test('media: each file keeps its own volume, a file never set starts at the default from the settings, and only so many are kept', () => {
  // Kept by an earlier build: a shared level of 0 must not silence files never set.
  let saved = { files: [], level: 0 } as Volumes;
  assert.deepEqual(startVolume(saved, 'c', 50), { own: undefined, level: 0.5 });
  saved = rememberVolume(saved, 'a', { level: 0.2, muted: true });
  saved = rememberVolume(saved, 'b', { level: 0.8, muted: false });
  assert.deepEqual([startVolume(saved, 'a', 50), startVolume(saved, 'b', 30), startVolume(saved, 'c', 50), startVolume(saved, 'c', 30)], [
    { own: { level: 0.2, muted: true }, level: 0.5 }, { own: { level: 0.8, muted: false }, level: 0.3 }, { own: undefined, level: 0.5 }, { own: undefined, level: 0.3 }]);
  assert.deepEqual([startVolume(saved, 'c', undefined).level, startVolume(saved, 'c', 150).level, startVolume(saved, 'c', 0).level], [0.5, 0.5, 0]);
  saved = rememberVolume(saved, 'a', { level: 0.2, muted: false });
  assert.deepEqual(saved.files.map(([file]) => file), ['b', 'a']);
  for (let i = 0; i < 198; i++) saved = rememberVolume(saved, `f${i}`, { level: 0.5, muted: false });
  const last = rememberVolume(saved, 'g', { level: 0.5, muted: false });
  assert.deepEqual([saved.files.length, last.files.length, startVolume(saved, 'b', 50).own, startVolume(last, 'b', 50).own], [200, 200, { level: 0.8, muted: false }, undefined]);
  assert.equal(volumeKey('H:/x/../A.mp4', true), volumeKey('h:\\a.mp4', true));
});

test('reply images: reject outside shares before I/O and accept only the project share', () => {
  for (const name of ['//other/share/a.png', '\\\\other\\share\\a.png', '\\/other/share/a.png', '\\\\?\\UNC\\other\\share\\a.png']) {
    assert.equal(previewPath(name, 'C:\\local'), undefined);
    assert.equal(previewPath(name, '\\\\host\\art\\project'), undefined);
  }
  assert.equal(previewPath('//host/art2/a.png', '\\\\host\\art\\project'), undefined);
  assert.ok(previewPath('//HOST/art/a.png', '\\\\host\\art\\project'));
});

test('image preview: accept up to 40 MiB but never search subfolders by basename', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'harness-preview-'));
  const file = saveAttachment(cwd, 'large.jpg', Buffer.alloc(1))!;
  truncateSync(file, 5 * 1024 * 1024);
  assert.ok((await imagePreview(file, cwd))?.startsWith('data:image/jpeg;base64,'));
  assert.equal(await imagePreview(file.split(/[\\/]/).pop()!, cwd), undefined);
  truncateSync(file, 40 * 1024 * 1024 + 1);
  assert.equal(await imagePreview(file, cwd), undefined);
});
