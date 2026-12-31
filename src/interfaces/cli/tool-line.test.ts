import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { toolLine } from './tool-line.js';

const ws = resolve('project');

test('names the call and what it touches, relative to the workspace', () => {
  assert.equal(toolLine('filesystem__read_text_file', { path: join(ws, 'notes.txt') }, ws), '  → read_text_file notes.txt');
  assert.equal(toolLine('mcp-shell-server__shell_execute', { command: ['ls', '-la'], directory: ws }, ws), '  → shell_execute ls -la');
  assert.equal(toolLine('grep', { pattern: 'TODO', path: join(ws, 'src') }, ws), '  → grep TODO in src');
  assert.equal(toolLine('db__list_tables', {}, ws), '  → db__list_tables');
});

test('a sibling of the workspace keeps its full path', () => {
  const other = `${ws}-old`;
  assert.equal(toolLine('read_file', { path: other }, ws), `  → read_file ${other}`);
});

test('stays on one line, cannot drive the terminal, and fits the width', () => {
  const line = toolLine('bash', { command: 'echo a\necho \u001b[2Jb' }, ws);
  assert.doesNotMatch(line, /[\n\u001b]/);
  const long = toolLine('bash', { command: 'x'.repeat(200) }, ws, 40);
  assert.equal(long.length, 39);
  assert.ok(long.endsWith('…'));
});
