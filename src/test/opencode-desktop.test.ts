import assert from 'node:assert/strict';
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OpenCodeAdapter, openCodeCandidates } from '../core/agents/opencode';

test('Windows: OpenCode Desktop moved its CLI out of resources', { skip: process.platform !== 'win32' }, async (t) => {
  const local = mkdtempSync(join(tmpdir(), 'harness-desktop-'));
  const desktop = join(local, 'Programs', 'ai.opencode.desktop');
  const current = join(desktop, 'opencode-cli.exe');
  const legacy = join(desktop, 'resources', 'opencode-cli.exe');
  const onPath = join(local, 'opencode.exe');
  // os.homedir() reads the native environment, so update the existing object.
  const env = { LOCALAPPDATA: local, USERPROFILE: local, PATH: local, NVM_BIN: '' };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  t.after(() => {
    rmSync(local, { recursive: true, force: true });
  });
  mkdirSync(join(desktop, 'resources'), { recursive: true });
  // A real executable that answers --version, without requiring OpenCode.
  copyFileSync(process.execPath, current);
  const detect = (path?: string) => new OpenCodeAdapter('test', () => ({ path })).detect();
  const auto = await detect();
  assert.equal(auto.path, current);
  assert.equal(auto.installed, true);
  assert.deepEqual(await openCodeCandidates([current, legacy]), [{ path: current, source: 'desktop' }]);

  linkSync(current, onPath);
  assert.equal((await detect()).path, onPath);
  assert.equal((await detect(legacy)).path, current);
  assert.equal((await detect(join(local, 'custom', 'resources', 'opencode-cli.exe'))).installed, false);
  linkSync(current, legacy);
  assert.equal((await detect(legacy)).path, legacy);
  assert.deepEqual(await openCodeCandidates([legacy, onPath]), [
    { path: onPath, source: 'path' },
    { path: current, source: 'desktop' },
    { path: legacy, source: 'desktop' },
  ]);
  renameSync(onPath, onPath + '.old');
  assert.equal((await detect()).path, current);
  renameSync(current, current + '.old');
  assert.equal((await detect()).path, legacy);
  assert.equal((await detect(current)).path, legacy);
  assert.deepEqual(await openCodeCandidates(), [{ path: legacy, source: 'desktop' }]);
});
