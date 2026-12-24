import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseOutputFormat, runResultFromChat, runResultFromError, formatRunResult } from './run-output.js';
import { CliUsageError } from './session.js';

test('output format defaults to text and accepts json in any case', () => {
  assert.equal(parseOutputFormat(undefined), 'text');
  assert.equal(parseOutputFormat('text'), 'text');
  assert.equal(parseOutputFormat('JSON'), 'json');
});

test('an unknown output format is a usage error', () => {
  assert.throws(() => parseOutputFormat('xml'), CliUsageError);
});

test('a chat response becomes one JSON line with the answer and session id', () => {
  const result = runResultFromChat(
    { content: 'Four.', toolsUsed: ['read_file'], iterations: 2, stopReason: 'completed' },
    'conv-1',
  );
  const text = formatRunResult(result);
  assert.ok(text.endsWith('\n'));
  assert.equal(text.trim().split('\n').length, 1);
  assert.deepEqual(JSON.parse(text), {
    ok: true, result: 'Four.', sessionId: 'conv-1', toolsUsed: ['read_file'], iterations: 2, stopReason: 'completed',
  });
});

test('an error becomes ok:false with the message', () => {
  const parsed = JSON.parse(formatRunResult(runResultFromError(new Error('no model'))));
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, 'no model');
  assert.equal(parsed.result, '');
});
