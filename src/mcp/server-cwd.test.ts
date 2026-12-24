import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mcpServerCwd } from './server-cwd.js';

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
