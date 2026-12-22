import { test } from 'node:test';
import assert from 'node:assert/strict';
import { argvWithDefaultCommand } from './argv.js';

test('no arguments mean chat', () => {
  assert.deepEqual(argvWithDefaultCommand([]), ['chat']);
});

test('options without a command go to chat', () => {
  assert.deepEqual(argvWithDefaultCommand(['--code', '--plan']), ['chat', '--code', '--plan']);
  assert.deepEqual(argvWithDefaultCommand(['--model', 'x']), ['chat', '--model', 'x']);
  assert.deepEqual(argvWithDefaultCommand(['--condensing-threshold', '12']), ['chat', '--condensing-threshold', '12']);
});

test('commands, help and version are left alone', () => {
  assert.deepEqual(argvWithDefaultCommand(['run', 'hi', '--code']), ['run', 'hi', '--code']);
  assert.deepEqual(argvWithDefaultCommand(['doctor']), ['doctor']);
  assert.deepEqual(argvWithDefaultCommand(['--help']), ['--help']);
  assert.deepEqual(argvWithDefaultCommand(['-V']), ['-V']);
  assert.deepEqual(argvWithDefaultCommand(['bogus']), ['bogus']);
});
