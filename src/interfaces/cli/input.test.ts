import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { PASTE_GAP_MS, readMessage } from './input.js';

function reading(paste = true) {
  const input = new EventEmitter();
  let holds = 0;
  let drop = () => {};
  const message = readMessage(input, { paste, onHold: d => { holds++; drop = d; } });
  const type = (...lines: string[]) => lines.forEach(line => input.emit('line', line));
  return { input, message, type, holds: () => holds, drop: () => drop() };
}
const pause = () => sleep(PASTE_GAP_MS * 3);

test('a typed line is sent as it is', async () => {
  const r = reading();
  r.type('  hello  ');
  assert.equal(await r.message, '  hello  ');
  assert.equal(r.holds(), 0);
  assert.equal(r.input.listenerCount('line'), 0);
});

test('a pasted block waits for Enter and is sent whole', async () => {
  const r = reading();
  r.type('one', '', 'three');
  await pause();
  assert.equal(r.holds(), 1);
  r.type('');
  assert.equal(await r.message, 'one\n\nthree');
});

test('Enter delivers a last pasted line that had no newline', async () => {
  const r = reading();
  r.type('one', 'two');
  await pause();
  r.type('three');
  assert.equal(await r.message, 'one\ntwo\nthree');
});

test('a second paste is added to the first', async () => {
  const r = reading();
  r.type('one', 'two');
  await pause();
  r.type('three', 'four');
  await pause();
  r.type('');
  assert.equal(await r.message, 'one\ntwo\nthree\nfour');
});

test('a held paste can be dropped, and end of input ends the chat', async () => {
  const dropped = reading();
  dropped.type('one', 'two');
  await pause();
  dropped.drop();
  assert.equal(await dropped.message, '');

  const closed = reading();
  closed.input.emit('close');
  assert.equal(await closed.message, null);
});

test('piped input is still read a line at a time', async () => {
  const r = reading(false);
  r.type('one', 'two');
  assert.equal(await r.message, 'one');
});
