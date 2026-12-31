import { test } from 'node:test';
import assert from 'node:assert/strict';
import { logger } from './logger.js';

test('warnings and errors go to stderr, progress to stdout', () => {
  const { log, error } = console;
  let out = '';
  let err = '';
  console.log = (line: unknown) => { out += `${line}\n`; };
  console.error = (line: unknown) => { err += `${line}\n`; };
  try {
    logger.info('progress');
    logger.warn('careful');
    logger.error('broken');
  } finally {
    console.log = log;
    console.error = error;
  }
  assert.match(out, /progress/);
  assert.doesNotMatch(out, /careful|broken/);
  assert.match(err, /careful/);
  assert.match(err, /broken/);
});

test('a tool call is logged, or handed to the listener when the log is off', () => {
  const { log } = console;
  let out = '';
  const heard: string[] = [];
  console.log = (line: unknown) => { out += `${line}\n`; };
  logger.setToolListener(name => heard.push(name));
  try {
    logger.tool('logged line', 'first', {});
    logger.setQuiet(true);
    logger.tool('hidden line', 'second', {});
  } finally {
    logger.setQuiet(false);
    logger.setToolListener(null);
    console.log = log;
  }
  assert.match(out, /logged line/);
  assert.doesNotMatch(out, /hidden line/);
  assert.deepEqual(heard, ['second']);
});
