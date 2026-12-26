import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createSpinner } from './spinner.js';

function terminal(columns: number) {
  const noop = () => true;
  return Object.assign(new PassThrough(), { isTTY: true, columns, cursorTo: noop, moveCursor: noop, clearLine: noop });
}

test('a terminal with 0 columns gets the text once, and stopping returns', () => {
  const stream = terminal(0);
  const spinner = createSpinner({ text: 'Thinking...', stream, discardStdin: false });
  spinner.start();
  assert.equal(spinner.isSpinning, false);
  spinner.stop();
  assert.match(String(stream.read()), /Thinking\.\.\./);
});

test('a terminal with a width still animates', () => {
  const spinner = createSpinner({ text: 'Thinking...', stream: terminal(80), isEnabled: true, discardStdin: false });
  spinner.start();
  assert.equal(spinner.isSpinning, true);
  spinner.stop();
});
