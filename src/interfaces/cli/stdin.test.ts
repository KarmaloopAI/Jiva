import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { firstByteTimeoutMs, promptWithInput, readPipedInput, stdinKind } from './stdin.js';

const noWarn = () => assert.fail('unexpected warning');

test('a redirected file is read, the null device is not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jiva-stdin-'));
  const file = join(dir, 'in.txt');
  writeFileSync(file, 'x');
  const fileFd = openSync(file, 'r');
  const nullFd = openSync(process.platform === 'win32' ? 'NUL' : '/dev/null', 'r');
  try {
    assert.equal(stdinKind(fileFd), 'file');
    assert.equal(stdinKind(nullFd), 'none');
  } finally {
    closeSync(fileFd);
    closeSync(nullFd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only pipes and sockets give up waiting', () => {
  assert.equal(firstByteTimeoutMs('file'), undefined);
  assert.ok(firstByteTimeoutMs('pipe')! > firstByteTimeoutMs('socket')!);
});

test('reads every chunk, including a character split between chunks', async () => {
  const stream = new PassThrough();
  const read = readPipedInput(stream, { firstByteMs: 1000, warn: noWarn });
  const bytes = Buffer.from('नमस्ते\n');
  stream.write(bytes.subarray(0, 4));
  stream.end(bytes.subarray(4));
  assert.equal(await read, 'नमस्ते\n');
});

test('gives up on a stream that stays open and silent', async () => {
  const warnings: string[] = [];
  const read = readPipedInput(new PassThrough(), { firstByteMs: 30, noticeMs: 5, warn: (m) => warnings.push(m) });
  assert.equal(await read, '');
  assert.equal(warnings.length, 2);
  assert.match(warnings[1], /running without it/);
});

test('once input starts, waits for the end however slow', async () => {
  const stream = new PassThrough();
  const read = readPipedInput(stream, { firstByteMs: 20, warn: noWarn });
  stream.write('a');
  setTimeout(() => stream.end('b'), 60);
  assert.equal(await read, 'ab');
});

test('refuses input over the limit instead of cutting it', async () => {
  const stream = new PassThrough();
  const read = readPipedInput(stream, { maxBytes: 4, warn: noWarn });
  stream.end('12345');
  await assert.rejects(read, /larger than/);
});

test('builds the message from prompt and input', () => {
  assert.equal(promptWithInput('review this', ''), 'review this');
  assert.equal(promptWithInput(undefined, 'do the thing\n'), 'do the thing\n');
  assert.equal(promptWithInput('review this', '+a\n'), 'review this\n\nInput piped on stdin:\n<stdin>\n+a\n</stdin>');
  assert.throws(() => promptWithInput(undefined, ' \n'), /Nothing to run/);
});
