import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

test('a workspace outside $HOME is left to the server', () => {
  const call = { command: 'ls' };
  assert.equal(shellCallArgs(call, resolve('/srv/project'), resolve('/home/me')), call);
});
