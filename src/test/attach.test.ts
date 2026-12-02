import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ATTACH_DIR, imagePreview, onAgentsHost, promptPath, saveAttachment } from '../core/attach';
import { splitAttachments } from '../core/paths';

test('attachments: files on disk are named by path, files that arrive as bytes are saved inside the project', () => {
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
  });
  assert.deepEqual(splitAttachments(`\`${shot}\``), { text: '', images: [shot] }, 'a message of one picture');
  assert.deepEqual(splitAttachments('run `npm test` in `src/app.ts`'), { text: 'run `npm test` in `src/app.ts`', images: [] });

  writeFileSync(join(cwd, 'pixel.png'), Buffer.from('fake image'));
  assert.equal(imagePreview('pixel.png', cwd), `data:image/png;base64,${Buffer.from('fake image').toString('base64')}`, 'a path from the project root');
  assert.equal(imagePreview(join(cwd, 'pixel.png'), cwd)?.slice(0, 22), 'data:image/png;base64,');
  assert.equal(imagePreview('missing.png', cwd), undefined);
  writeFileSync(join(cwd, 'notes.txt'), 'text');
  assert.equal(imagePreview('notes.txt', cwd), undefined, 'a file that is not an image');

  // Dragged files, by the scheme the webview reports and whether the window is a remote one.
  assert.ok(onAgentsHost('file', false), 'a local window');
  assert.ok(!onAgentsHost('vscode-remote', false));
  assert.ok(onAgentsHost('vscode-remote', true), 'a remote window: the files of the host the agents run on');
  assert.ok(!onAgentsHost('file', true), 'a remote window: a file of the machine in front of the CEO');
  assert.ok(!onAgentsHost('https', false));
});
