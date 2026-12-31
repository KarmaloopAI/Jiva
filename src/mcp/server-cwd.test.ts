import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mcpServerCwd, shellCallArgs, takesWorkspace } from './server-cwd.js';

test('the shell server starts in ~/.jiva/logs, pinned or not', () => {
  const home = mkdtempSync(join(tmpdir(), 'jiva-home-'));
  try {
    for (const pkg of ['@mkusaka/mcp-shell-server', '@mkusaka/mcp-shell-server@0.1.1']) {
      assert.equal(mcpServerCwd(['-y', pkg], home), join(home, '.jiva', 'logs'));
    }
    assert.ok(existsSync(join(home, '.jiva', 'logs')));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('falls back to the temp folder when the logs folder cannot be made', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jiva-home-'));
  const notAFolder = join(dir, 'file');
  writeFileSync(notAFolder, '');
  try {
    assert.equal(mcpServerCwd(['-y', '@mkusaka/mcp-shell-server'], notAFolder), tmpdir());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('other servers keep the current folder', () => {
  assert.equal(mcpServerCwd(['-y', '@modelcontextprotocol/server-filesystem@2', '/work']), undefined);
  assert.equal(mcpServerCwd(['-y', '@mkusaka/mcp-shell-server-other']), undefined);
});

test('only the shell server without its own -w takes the workspace', () => {
  assert.equal(takesWorkspace(['-y', '@mkusaka/mcp-shell-server@0.1.1']), true);
  assert.equal(takesWorkspace(['-y', '@mkusaka/mcp-shell-server', '-w', '/x']), false);
  assert.equal(takesWorkspace(['-y', '@mkusaka/mcp-shell-server', '--working-dir=/x']), false);
  assert.equal(takesWorkspace(['-y', 'some-other-server']), false);
});

test('shell commands default to the workspace', () => {
  const home = resolve('/home/me');
  const project = join(home, 'project');
  assert.deepEqual(shellCallArgs({ command: 'ls' }, project, home), { command: 'ls', workingDir: project });
  assert.equal(shellCallArgs({ command: 'ls', workingDir: 'src' }, project, home).workingDir, join(project, 'src'));
  assert.equal(shellCallArgs({ command: 'ls', workingDir: home }, project, home).workingDir, home);
});

test('a workspace outside $HOME is entered by the command', { skip: process.platform === 'win32' }, () => {
  const home = resolve('/home/me');
  const project = resolve('/srv/project');
  assert.deepEqual(shellCallArgs({ command: 'ls' }, project, home, 'linux'), {
    command: `cd '${project}' || exit 1\nls`,
  });
  assert.deepEqual(shellCallArgs({ command: 'ls', workingDir: 'src' }, project, home, 'linux'), {
    command: `cd '${join(project, 'src')}' || exit 1\nls`,
  });
});

test('outside $HOME, only folders in the workspace are entered', () => {
  const home = resolve('/home/me');
  const project = resolve('/srv/project');
  const elsewhere = shellCallArgs({ command: 'ls', workingDir: '/etc' }, project, home, 'linux');
  assert.deepEqual(elsewhere, { command: 'ls', workingDir: resolve('/etc') });
  assert.equal(shellCallArgs({ command: 'ls', workingDir: home }, project, home, 'linux').workingDir, home);
});

test('outside $HOME, a path with a backslash is never put in a command', () => {
  const home = resolve('/home/me');
  const project = resolve('/srv/project');
  const call = shellCallArgs({ command: 'ls', workingDir: "a\\'; touch x #" }, project, home, 'linux');
  assert.equal(call.command, 'ls');
  assert.equal(call.workingDir, resolve(project, "a\\'; touch x #"));
});

test('on Windows a workspace outside the home folder is left to the server', () => {
  const call = { command: 'dir' };
  assert.equal(shellCallArgs(call, resolve('/srv/project'), resolve('/home/me'), 'win32'), call);
});

test('the added cd reaches a folder with quotes and spaces, and keeps the exit status', { skip: process.platform === 'win32' }, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jiva it's $HOME `x` ")));
  try {
    const run = (command: string) =>
      spawnSync('/bin/sh', ['-c', shellCallArgs({ command }, dir, join(dir, 'home'), 'linux').command], {
        encoding: 'utf8',
      });
    assert.equal(run('pwd -P # a comment').stdout.trim(), dir);
    assert.equal(run('false').status, 1);
    rmSync(dir, { recursive: true, force: true });
    const gone = run('echo ran');
    assert.notEqual(gone.status, 0);
    assert.equal(gone.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
