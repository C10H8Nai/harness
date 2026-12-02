import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executableAt, launcher, readShim, runText } from '../core/proc';

/** What `npm install -g` writes next to a package's shell script on Windows. */
const npmShim = (script: string) =>
  [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${script}" %*`,
    '',
  ].join('\r\n');

function files(names: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'harness-proc-'));
  for (const [name, content] of Object.entries(names)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
}

test('proc: on Windows a bare name stands for the .exe or the .cmd, not for the shell script of that name', async () => {
  const dir = files({ codex: '#!/bin/sh\n', 'codex.cmd': '', 'codex.ps1': '', 'claude.exe': '', 'both.cmd': '', 'both.exe': '' });
  assert.equal(await executableAt(join(dir, 'codex'), true), join(dir, 'codex.cmd'));
  assert.equal(await executableAt(join(dir, 'claude'), true), join(dir, 'claude.exe'));
  assert.equal(await executableAt(join(dir, 'both'), true), join(dir, 'both.exe'), 'a program before a script');
  assert.equal(await executableAt(join(dir, 'claude.exe'), true), join(dir, 'claude.exe'), 'a full name is taken as it is');
  assert.equal(await executableAt(join(dir, 'missing'), true), undefined);
  assert.equal(await executableAt(join(dir, 'codex'), false), join(dir, 'codex'), 'elsewhere the name is the file');
});

test('proc: a package manager\'s shim is started as node with its script, without a shell', () => {
  /** The older cmd-shim layout, which pnpm and Yarn 1 write. */
  const pnpmShim = (script: string) =>
    `@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "${script}" %*\r\n) ELSE (\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  "${script}" %*\r\n)\r\n`;
  const dir = files({
    'codex.cmd': npmShim('node_modules\\@openai\\codex\\bin\\codex.js'),
    'native.cmd': '@"%~dp0\\node_modules\\tool\\bin\\tool.exe"   %*\r\n',
    'pnpm.cmd': pnpmShim('%~dp0\\global\\5\\node_modules\\pkg\\cli.js'),
    'pnpm-other-drive.cmd': pnpmShim('D:\\pnpm\\global\\5\\node_modules\\pkg\\cli.js'),
    // `yarn global add` writes a shim of the shim in node_modules/.bin.
    'yarn/bin/codex.cmd': '@"%~dp0\\..\\global\\node_modules\\.bin\\codex.cmd"   %*\r\n',
    'yarn/global/node_modules/.bin/codex.cmd': pnpmShim('%~dp0\\..\\@openai\\codex\\bin\\codex.js'),
    'other.cmd': '@echo off\r\necho hello\r\n',
    'wrapper.cmd': '@echo off\r\nset CODEX_HOME=%~dp0\\home\r\n"%~dp0\\tools\\codex.exe" %*\r\n',
    'with-node/tool.cmd': npmShim('node_modules\\tool\\cli.js'),
    'with-node/node.exe': '',
  });
  const script = join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  assert.deepEqual(readShim(join(dir, 'codex.cmd')), { target: script, node: true });
  assert.deepEqual(launcher(join(dir, 'codex.cmd'), true), { file: 'node', args: [script] });
  assert.deepEqual(launcher(join(dir, 'pnpm.cmd'), true), { file: 'node', args: [join(dir, 'global', '5', 'node_modules', 'pkg', 'cli.js')] });
  assert.deepEqual(launcher(join(dir, 'pnpm-other-drive.cmd'), true), { file: 'node', args: ['D:\\pnpm\\global\\5\\node_modules\\pkg\\cli.js'] }, 'an absolute target');
  assert.deepEqual(
    launcher(join(dir, 'yarn', 'bin', 'codex.cmd'), true),
    { file: 'node', args: [join(dir, 'yarn', 'global', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')] },
    'a shim of a shim',
  );
  assert.deepEqual(launcher(join(dir, 'native.cmd'), true), { file: join(dir, 'node_modules', 'tool', 'bin', 'tool.exe'), args: [] }, 'a shim of a program');
  assert.deepEqual(
    launcher(join(dir, 'with-node', 'tool.cmd'), true),
    { file: join(dir, 'with-node', 'node.exe'), args: [join(dir, 'with-node', 'node_modules', 'tool', 'cli.js')] },
    'the node that ships next to the shim',
  );

  assert.deepEqual(launcher(join(dir, 'other.cmd'), true), { file: join(dir, 'other.cmd'), args: [] }, 'not a shim: left alone');
  assert.deepEqual(launcher(join(dir, 'wrapper.cmd'), true), { file: join(dir, 'wrapper.cmd'), args: [] }, 'a batch file that does more than start a program is not a shim');
  assert.deepEqual(launcher(join(dir, 'claude.exe'), true), { file: join(dir, 'claude.exe'), args: [] });
  assert.deepEqual(launcher(join(dir, 'codex.cmd'), false), { file: join(dir, 'codex.cmd'), args: [] }, 'only on Windows');
});

test('proc: a CLI behind a shim runs on Windows, and its arguments arrive untouched', { skip: process.platform !== 'win32' }, async () => {
  const dir = files({
    'echo.cmd': npmShim('node_modules\\echo\\cli.js'),
    'node_modules/echo/cli.js': 'console.log(JSON.stringify(process.argv.slice(2)));\n',
  });
  const args = ['-p', 'a & b | c > d', '%PATH%', '"quoted" ^caret', 'line one\nline two', "it's"];
  assert.deepEqual(JSON.parse(await runText(join(dir, 'echo.cmd'), args)), args);
});
